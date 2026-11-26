// Simulador do ESP32 — publica leituras falsas no MQTT para testar o backend
// e o dashboard enquanto o sensor de verdade não está montado.
//
// Uso:  npm run simular
//       (opcional) MQTT_URL=mqtt://outro-broker:1883 npm run simular
//
// Publica exatamente no mesmo formato que o firmware do ESP32:
//   tópico nivel-agua/leitura  ->  {"distancia_cm": 63.42}
//   tópico nivel-agua/status   ->  online / offline (LWT)

import mqtt from 'mqtt';

const URL = process.env.MQTT_URL ?? 'mqtt://127.0.0.1:1883';
const TOPICO_BASE = process.env.TOPICO_BASE ?? 'nivel-agua';
const ALTURA_SENSOR_FUNDO = 100; // cm (mesmo valor do sketch)
const INTERVALO_MS = 500;        // mesmo delay do sketch

// Ciclo: parado -> enchendo -> parado -> esvaziando -> ...
const FASES = [
  { nome: 'parado', duracaoS: 15, taxaCmMin: 0 },
  { nome: 'enchendo', duracaoS: 60, taxaCmMin: 40 },
  { nome: 'parado', duracaoS: 15, taxaCmMin: 0 },
  { nome: 'esvaziando', duracaoS: 40, taxaCmMin: -45 },
];

let alturaAgua = 10; // cm
let fase = 0;
let inicioFase = Date.now();

const cliente = mqtt.connect(URL, {
  clientId: `esp32-simulado-${Math.random().toString(16).slice(2, 6)}`,
  will: { topic: `${TOPICO_BASE}/status`, payload: 'offline', retain: true, qos: 1 },
});

cliente.on('connect', () => {
  console.log(`[simulador] conectado em ${URL}`);
  cliente.publish(`${TOPICO_BASE}/status`, 'online', { retain: true, qos: 1 });
  setInterval(tick, INTERVALO_MS);
});
cliente.on('error', (e) => console.error('[simulador] erro:', e.message));

function tick() {
  const f = FASES[fase];
  if ((Date.now() - inicioFase) / 1000 >= f.duracaoS) {
    fase = (fase + 1) % FASES.length;
    inicioFase = Date.now();
    console.log(`[simulador] fase: ${FASES[fase].nome}`);
  }

  alturaAgua += (FASES[fase].taxaCmMin / 60) * (INTERVALO_MS / 1000);
  alturaAgua = Math.max(2, Math.min(alturaAgua, 95));

  // ruído típico do HC-SR04 (~±0,3 cm) e, de vez em quando, uma leitura perdida
  if (Math.random() < 0.02) {
    cliente.publish(`${TOPICO_BASE}/leitura`, JSON.stringify({ erro: 'sem_leitura' }));
    return;
  }
  const ruido = (Math.random() - 0.5) * 0.6;
  const distancia = ALTURA_SENSOR_FUNDO - alturaAgua + ruido;
  cliente.publish(`${TOPICO_BASE}/leitura`, JSON.stringify({ distancia_cm: Number(distancia.toFixed(2)) }));
}

process.on('SIGINT', () => {
  cliente.publish(`${TOPICO_BASE}/status`, 'offline', { retain: true }, () => process.exit(0));
});
