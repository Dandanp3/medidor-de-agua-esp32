// Backend do medidor de nível de água (ESP32 + HC-SR04)
//
// - Sobe um broker MQTT embutido (porta 1883) — ou conecta num broker externo se MQTT_URL for definido
// - Recebe a distância medida pelo ESP32 no tópico nivel-agua/leitura
// - Calcula altura da água, % do recipiente, taxa de subida (cm/min), tendência,
//   há quanto tempo está subindo e a previsão para atingir o nível de alerta
// - Guarda o histórico em data/leituras.csv
// - Serve o dashboard (public/) + API REST + WebSocket em tempo real

import { createServer as createTcpServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import express from 'express';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- Configuração
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 3000);
const MQTT_PORT = Number(process.env.MQTT_PORT ?? 1883);
const MQTT_URL = process.env.MQTT_URL; // ex.: mqtt://broker.hivemq.com (se vazio, usa o broker embutido)
const TOPICO_BASE = process.env.TOPICO_BASE ?? 'nivel-agua';

const TOPICO_LEITURA = `${TOPICO_BASE}/leitura`;       // ESP32 -> backend
const TOPICO_STATUS = `${TOPICO_BASE}/status`;         // ESP32 -> backend (online/offline, LWT)
const TOPICO_PROCESSADO = `${TOPICO_BASE}/processado`; // backend -> quem quiser ouvir

const DATA_DIR = path.join(__dirname, 'data');
const ARQ_CONFIG = path.join(DATA_DIR, 'config.json');
const ARQ_CSV = path.join(DATA_DIR, 'leituras.csv');

const JANELA_TAXA_S = 30;        // janela (s) usada para calcular a taxa de subida
const LIMIAR_TENDENCIA = 0.5;    // cm/min — abaixo disso considera "estável"
const SENSOR_OFFLINE_S = 10;     // sem leitura por esse tempo => sensor offline
const MAX_HISTORICO = 20000;     // pontos mantidos em memória

const CONFIG_PADRAO = {
  alturaSensorFundo: 100, // cm entre o sensor e o fundo do recipiente (igual ao sketch)
  nivelAlerta: 80,        // cm de água a partir do qual o dashboard alerta
};

fs.mkdirSync(DATA_DIR, { recursive: true });

function carregarConfig() {
  try {
    return { ...CONFIG_PADRAO, ...JSON.parse(fs.readFileSync(ARQ_CONFIG, 'utf8')) };
  } catch {
    return { ...CONFIG_PADRAO };
  }
}
let config = carregarConfig();

// ---------------------------------------------------------------- Estado
const historico = []; // { t, distancia, altura, taxa, tendencia }
let ultimoEstado = null;
let inicioSubida = null;    // timestamp (ms) em que a água começou a subir
let ultimaSubida = null;    // { inicio, fim, duracaoS, alturaInicial, alturaFinal } — último episódio de subida completo
let statusEsp = 'desconhecido';
let ultimaLeituraEm = null;
let leiturasInvalidas = 0;

carregarHistoricoCsv();

// ---------------------------------------------------------------- Lógica
function calcularAltura(distancia) {
  const altura = config.alturaSensorFundo - distancia;
  return Math.max(0, Math.min(altura, config.alturaSensorFundo));
}

// Taxa (cm/min) por regressão linear dos pontos dos últimos JANELA_TAXA_S segundos.
// Regressão em vez de "último - primeiro" deixa a taxa bem menos sensível ao ruído do HC-SR04.
function calcularTaxa(agora) {
  const inicio = agora - JANELA_TAXA_S * 1000;
  const pts = [];
  for (let i = historico.length - 1; i >= 0 && historico[i].t >= inicio; i--) pts.push(historico[i]);
  // precisa de pelo menos 10 pontos cobrindo 10 s, senão o ruído vira "tendência"
  if (pts.length < 10 || pts[0].t - pts[pts.length - 1].t < 10000) return 0;

  const n = pts.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of pts) {
    const x = (p.t - inicio) / 60000; // minutos
    sx += x; sy += p.altura; sxx += x * x; sxy += x * p.altura;
  }
  const den = n * sxx - sx * sx;
  if (den === 0) return 0;
  return (n * sxy - sx * sy) / den;
}

function classificarTendencia(taxa) {
  if (taxa > LIMIAR_TENDENCIA) return 'subindo';
  if (taxa < -LIMIAR_TENDENCIA) return 'descendo';
  return 'estavel';
}

function processarLeitura(distancia, t = Date.now()) {
  const altura = calcularAltura(distancia);
  const ponto = { t, distancia: arred(distancia), altura: arred(altura), taxa: 0, tendencia: 'estavel' };
  historico.push(ponto);
  if (historico.length > MAX_HISTORICO) historico.splice(0, historico.length - MAX_HISTORICO);

  const taxa = calcularTaxa(t);
  const tendencia = classificarTendencia(taxa);
  ponto.taxa = arred(taxa);
  ponto.tendencia = tendencia;

  // Controle do "tempo subindo"
  if (tendencia === 'subindo') {
    if (inicioSubida === null) inicioSubida = encontrarInicioSubida(t);
  } else if (inicioSubida !== null) {
    const pInicio = historico.find((p) => p.t >= inicioSubida);
    const subiuCm = ponto.altura - (pInicio?.altura ?? ponto.altura);
    // ignora "subidas" curtas/pequenas demais (ruído)
    if (t - inicioSubida >= 10000 && subiuCm >= 1) ultimaSubida = {
      inicio: inicioSubida,
      fim: t,
      duracaoS: Math.round((t - inicioSubida) / 1000),
      alturaInicial: pInicio?.altura ?? null,
      alturaFinal: ponto.altura,
    };
    inicioSubida = null;
  }

  // Previsão para atingir o nível de alerta (só faz sentido se está subindo)
  let previsaoAlertaS = null;
  if (tendencia === 'subindo' && altura < config.nivelAlerta) {
    previsaoAlertaS = Math.round(((config.nivelAlerta - altura) / taxa) * 60);
  }

  ultimaLeituraEm = t;
  ultimoEstado = {
    t,
    distancia: ponto.distancia,
    altura: ponto.altura,
    percentual: arred((altura / config.alturaSensorFundo) * 100, 1),
    taxa: ponto.taxa,
    tendencia,
    subindoDesde: inicioSubida,
    tempoSubindoS: inicioSubida ? Math.round((t - inicioSubida) / 1000) : 0,
    ultimaSubida,
    previsaoAlertaS,
    emAlerta: altura >= config.nivelAlerta,
    sensor: statusSensor(),
    config,
  };

  salvarCsv(ponto);
  publicarProcessado(ultimoEstado);
  transmitir({ tipo: 'leitura', estado: ultimoEstado, ponto });
}

// Quando a tendência vira "subindo", o início real da subida é um pouco antes
// (a regressão precisa de alguns segundos para perceber). Volta no histórico
// até achar o ponto mais baixo antes da subida.
function encontrarInicioSubida(agora) {
  const limite = agora - JANELA_TAXA_S * 1000;
  let menor = historico[historico.length - 1];
  for (let i = historico.length - 1; i >= 0 && historico[i].t >= limite; i--) {
    if (historico[i].altura <= menor.altura) menor = historico[i];
  }
  return menor.t;
}

function statusSensor() {
  if (statusEsp === 'offline') return 'offline';
  if (!ultimaLeituraEm) return statusEsp === 'online' ? 'online' : 'sem dados';
  return Date.now() - ultimaLeituraEm > SENSOR_OFFLINE_S * 1000 ? 'offline' : 'online';
}

function arred(v, casas = 2) {
  const f = 10 ** casas;
  return Math.round(v * f) / f;
}

// Aceita: {"distancia_cm": 42.3}  |  {"erro": "sem_leitura"}  |  42.3
function interpretarMensagem(payload) {
  const texto = payload.toString().trim();
  let distancia;
  try {
    const obj = JSON.parse(texto);
    distancia = typeof obj === 'number' ? obj : obj.distancia_cm ?? obj.distancia;
  } catch {
    distancia = Number(texto);
  }
  distancia = Number(distancia);
  // HC-SR04 mede de ~2 cm a ~400 cm; fora disso é leitura inválida
  if (!Number.isFinite(distancia) || distancia < 2 || distancia > 400) return null;
  return distancia;
}

// ---------------------------------------------------------------- Persistência (CSV)
function salvarCsv(p) {
  if (!fs.existsSync(ARQ_CSV)) {
    fs.writeFileSync(ARQ_CSV, 'data_hora,timestamp_ms,distancia_cm,altura_cm,taxa_cm_min,tendencia\n');
  }
  fs.appendFile(
    ARQ_CSV,
    `${new Date(p.t).toISOString()},${p.t},${p.distancia},${p.altura},${p.taxa},${p.tendencia}\n`,
    () => {},
  );
}

function carregarHistoricoCsv() {
  if (!fs.existsSync(ARQ_CSV)) return;
  const linhas = fs.readFileSync(ARQ_CSV, 'utf8').trim().split('\n').slice(1).slice(-MAX_HISTORICO);
  for (const l of linhas) {
    const [, t, distancia, altura, taxa, tendencia] = l.split(',');
    if (!t) continue;
    historico.push({ t: Number(t), distancia: Number(distancia), altura: Number(altura), taxa: Number(taxa), tendencia });
  }
  console.log(`[historico] ${historico.length} leituras carregadas de ${path.basename(ARQ_CSV)}`);
}

// ---------------------------------------------------------------- MQTT
let clienteMqtt;

async function iniciarMqtt() {
  let url = MQTT_URL;
  if (!url) {
    const broker = await Aedes.createBroker();
    const tcp = createTcpServer(broker.handle);
    await new Promise((ok) => tcp.listen(MQTT_PORT, '0.0.0.0', ok));
    console.log(`[mqtt] broker embutido ouvindo na porta ${MQTT_PORT}`);
    broker.on('client', (c) => console.log(`[mqtt] cliente conectou: ${c.id}`));
    broker.on('clientDisconnect', (c) => console.log(`[mqtt] cliente desconectou: ${c.id}`));
    url = `mqtt://127.0.0.1:${MQTT_PORT}`;
  }

  clienteMqtt = mqtt.connect(url, { clientId: `backend-nivel-${Math.random().toString(16).slice(2, 8)}` });
  clienteMqtt.on('connect', () => {
    console.log(`[mqtt] backend conectado em ${url}`);
    clienteMqtt.subscribe([TOPICO_LEITURA, TOPICO_STATUS]);
  });
  clienteMqtt.on('error', (e) => console.error('[mqtt] erro:', e.message));
  clienteMqtt.on('message', (topico, payload) => {
    if (topico === TOPICO_STATUS) {
      statusEsp = payload.toString().trim().toLowerCase();
      console.log(`[mqtt] status do ESP32: ${statusEsp}`);
      transmitir({ tipo: 'status', sensor: statusSensor() });
      return;
    }
    if (topico === TOPICO_LEITURA) {
      const distancia = interpretarMensagem(payload);
      if (distancia === null) {
        leiturasInvalidas++;
        transmitir({ tipo: 'leitura_invalida', total: leiturasInvalidas, bruto: payload.toString().slice(0, 100) });
        return;
      }
      if (statusEsp !== 'online') statusEsp = 'online';
      processarLeitura(distancia);
    }
  });
}

function publicarProcessado(estado) {
  if (!clienteMqtt?.connected) return;
  const { config: _c, ...resumo } = estado;
  clienteMqtt.publish(TOPICO_PROCESSADO, JSON.stringify(resumo));
}

// ---------------------------------------------------------------- HTTP + WebSocket
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/estado', (_req, res) => {
  res.json(ultimoEstado ? { ...ultimoEstado, sensor: statusSensor(), config } : { sensor: statusSensor(), config });
});

app.get('/api/historico', (req, res) => {
  const minutos = Number(req.query.minutos ?? 10);
  const desde = Date.now() - minutos * 60000;
  res.json(historico.filter((p) => p.t >= desde));
});

app.get('/api/config', (_req, res) => res.json(config));

app.post('/api/config', (req, res) => {
  const novo = { ...config };
  for (const k of Object.keys(CONFIG_PADRAO)) {
    if (req.body?.[k] !== undefined) {
      const v = Number(req.body[k]);
      if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ erro: `valor inválido para ${k}` });
      novo[k] = v;
    }
  }
  config = novo;
  fs.writeFileSync(ARQ_CONFIG, JSON.stringify(config, null, 2));
  transmitir({ tipo: 'config', config });
  res.json(config);
});

app.get('/api/exportar.csv', (_req, res) => {
  if (!fs.existsSync(ARQ_CSV)) return res.status(404).send('Sem leituras ainda');
  res.download(ARQ_CSV, 'leituras.csv');
});

app.delete('/api/historico', (_req, res) => {
  historico.length = 0;
  inicioSubida = null;
  ultimaSubida = null;
  ultimoEstado = null;
  if (fs.existsSync(ARQ_CSV)) fs.unlinkSync(ARQ_CSV);
  transmitir({ tipo: 'limpo' });
  res.json({ ok: true });
});

const servidorHttp = createHttpServer(app);
const wss = new WebSocketServer({ server: servidorHttp, path: '/ws' });

function transmitir(msg) {
  const txt = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(txt);
}

// Reavalia o status do sensor periodicamente (para o dashboard perceber quando ele cai)
let ultimoStatusEnviado = null;
setInterval(() => {
  const s = statusSensor();
  if (s !== ultimoStatusEnviado) {
    ultimoStatusEnviado = s;
    transmitir({ tipo: 'status', sensor: s });
  }
}, 2000);

await iniciarMqtt();
servidorHttp.listen(HTTP_PORT, () => {
  console.log(`[http] dashboard em http://localhost:${HTTP_PORT}`);
});
