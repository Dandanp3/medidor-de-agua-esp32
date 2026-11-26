# Medidor de nível de água — ESP32 + HC-SR04 + MQTT

```
ESP32 + HC-SR04  ──MQTT──▶  Backend (Node.js)  ──WebSocket──▶  Dashboard (navegador)
  mede distância            broker MQTT embutido               altura, %, velocidade,
  nivel-agua/leitura        calcula altura/taxa/tempo           tempo subindo, gráfico,
                            salva CSV                           calibração, exportar CSV
```

## Pastas

| Pasta | O que é |
|---|---|
| `firmware/sensor_mqtt/sensor_mqtt.ino` | Sketch do ESP32: o mesmo do original + Wi-Fi + MQTT + filtro de mediana |
| `backend/server.js` | Broker MQTT + lógica + API + WebSocket |
| `backend/public/index.html` | Dashboard |
| `backend/simulador.js` | Finge ser o ESP32 (para testar sem o sensor) |
| `backend/data/` | `leituras.csv` (histórico) e `config.json` (calibração) |

## Baixando o repositório (primeira vez)

Precisa de [Git](https://git-scm.com) e [Node.js](https://nodejs.org) 20+ (versão LTS).

```powershell
git clone <URL-DO-REPOSITORIO>
cd <nome-do-repositorio>/backend
npm install
```

O `npm install` baixa as dependências (`node_modules/`), que não vão para o GitHub.

Para o ESP32: dentro de `firmware/sensor_mqtt/`, copie `secrets.example.h` para `secrets.h` e preencha Wi-Fi e IP. O `secrets.h` não vai para o GitHub.

## Rodando

```powershell
cd backend
npm start
```

Abra http://localhost:3000.

### Sem o sensor (enquanto o cabo não chega)

Em outro terminal:

```powershell
cd backend
npm run simular
```

O simulador publica no mesmo tópico e formato do ESP32, num ciclo parado → enchendo → parado → esvaziando.

### Com o ESP32

1. Arduino IDE → Gerenciador de Bibliotecas → instale **PubSubClient**.
2. Em `secrets.h` (copiado de `secrets.example.h`), preencha Wi-Fi, senha e o IP do PC que roda o backend (veja com `ipconfig`).
3. ESP32 e PC na **mesma rede**. Na primeira vez que rodar `npm start`, permita o Node.js no Firewall do Windows (rede privada), senão o ESP32 não alcança a porta 1883.
4. Grave e abra o Monitor Serial (115200) — deve aparecer `Conectando no MQTT ... OK`.

Fiação (igual ao sketch original): TRIG → GPIO 5, ECHO → GPIO 18, VCC → 5V (VIN), GND → GND.
O ECHO do HC-SR04 sai em 5 V; o ideal é um divisor de tensão (ex.: 1 kΩ + 2 kΩ) antes do GPIO 18.

## Contrato MQTT

| Tópico | Quem publica | Conteúdo |
|---|---|---|
| `nivel-agua/leitura` | ESP32 | `{"distancia_cm": 42.3}` ou `{"erro":"sem_leitura"}` |
| `nivel-agua/status` | ESP32 | `online` / `offline` (retain + last will) |
| `nivel-agua/processado` | backend | estado calculado (altura, taxa, tendência…) em JSON |

Para usar um broker externo em vez do embutido: `$env:MQTT_URL="mqtt://broker.hivemq.com"; npm start` (e troque `MQTT_SERVIDOR_CFG` no `secrets.h`).

## Lógica do backend

- **Altura da água** = distância sensor→fundo − distância medida (limitada entre 0 e o máximo).
- **Velocidade (cm/min)** = regressão linear das leituras dos últimos 30 s (bem menos sensível ao ruído do que "última − primeira").
- **Tendência**: > +0,5 cm/min subindo, < −0,5 descendo, senão estável.
- **Tempo subindo**: conta desde o ponto mais baixo antes da subida começar; quando para, vira "última subida" (duração e de quanto a quanto subiu).
- **Previsão p/ alerta**: (nível de alerta − altura atual) ÷ velocidade, só enquanto sobe.
- **Sensor online/offline**: last will do MQTT + 10 s sem leitura.

## API

- `GET /api/estado` — estado atual
- `GET /api/historico?minutos=10` — leituras
- `GET /api/config` / `POST /api/config` — `{ alturaSensorFundo, nivelAlerta }`
- `GET /api/exportar.csv` — baixa o histórico
- `DELETE /api/historico` — apaga o histórico
- WebSocket `/ws` — leituras em tempo real
