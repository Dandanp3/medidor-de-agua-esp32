// Medidor de altura de água com ESP32 + HC-SR04 — versão com Wi-Fi + MQTT
//
// Baseado no sketch original (mesma medição, mesmos pinos). O que mudou:
//   - conecta no Wi-Fi e no broker MQTT
//   - publica a distância em JSON no tópico  nivel-agua/leitura
//   - avisa online/offline no tópico          nivel-agua/status (com "last will")
//   - faz a mediana de 5 leituras para tirar o ruído do HC-SR04
//   - continua imprimindo no Serial, igual ao original
//
// A altura da água, a taxa de subida, o tempo subindo etc. são calculados no
// backend — assim dá para recalibrar pelo dashboard sem regravar o ESP32.
//
// Biblioteca necessária (Arduino IDE > Gerenciador de Bibliotecas):
//   PubSubClient  (Nick O'Leary)
//
// Antes de compilar: copie secrets.example.h para secrets.h e preencha.

#include <WiFi.h>
#include <PubSubClient.h>

// ======================= CONFIGURE AQUI =======================
// Wi-Fi e IP do backend ficam em secrets.h (copie de secrets.example.h).
#include "secrets.h"
const char* WIFI_SSID     = WIFI_SSID_CFG;
const char* WIFI_SENHA    = WIFI_SENHA_CFG;
const char* MQTT_SERVIDOR = MQTT_SERVIDOR_CFG;
const int   MQTT_PORTA    = 1883;
// ==============================================================

const char* TOPICO_LEITURA = "nivel-agua/leitura";
const char* TOPICO_STATUS  = "nivel-agua/status";

const int PINO_TRIG = 5;
const int PINO_ECHO = 18;

// Distância (em cm) entre o sensor e o fundo do recipiente (usada só no Serial;
// o backend usa o valor configurado no dashboard)
const float ALTURA_SENSOR_FUNDO = 100.0;

const unsigned long INTERVALO_MS = 500;

WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);
unsigned long ultimoEnvio = 0;

void setup() {
  Serial.begin(115200);
  pinMode(PINO_TRIG, OUTPUT);
  pinMode(PINO_ECHO, INPUT);

  conectarWiFi();
  mqtt.setServer(MQTT_SERVIDOR, MQTT_PORTA);
}

// Retorna a distância em cm entre o sensor e a superfície, ou -1 se não houver leitura
float medirDistancia() {
  digitalWrite(PINO_TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(PINO_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PINO_TRIG, LOW);

  // Tempo de ida e volta do som, em microssegundos (timeout de 30 ms)
  long duracao = pulseIn(PINO_ECHO, HIGH, 30000);

  if (duracao == 0) {
    return -1;
  }

  // Velocidade do som: 0,0343 cm/us. Divide por 2 porque o som vai e volta.
  return duracao * 0.0343 / 2;
}

// Faz 5 medições e devolve a mediana das válidas (-1 se nenhuma for válida)
float medirDistanciaFiltrada() {
  float v[5];
  int n = 0;
  for (int i = 0; i < 5; i++) {
    float d = medirDistancia();
    if (d > 0) v[n++] = d;
    delay(30); // dá tempo do eco anterior sumir
  }
  if (n == 0) return -1;

  // ordena (insertion sort — são no máximo 5 valores)
  for (int i = 1; i < n; i++) {
    float x = v[i];
    int j = i - 1;
    while (j >= 0 && v[j] > x) { v[j + 1] = v[j]; j--; }
    v[j + 1] = x;
  }
  return v[n / 2];
}

void conectarWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.print("Conectando no Wi-Fi ");
  Serial.print(WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_SENHA);
  unsigned long inicio = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - inicio < 15000) {
    delay(500);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print(" OK, IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println(" falhou (vai tentar de novo)");
  }
}

void conectarMQTT() {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;

  String clientId = "esp32-nivel-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  Serial.print("Conectando no MQTT ");
  Serial.print(MQTT_SERVIDOR);

  // "Last will": se o ESP32 cair, o broker publica "offline" sozinho
  if (mqtt.connect(clientId.c_str(), TOPICO_STATUS, 1, true, "offline")) {
    Serial.println(" OK");
    mqtt.publish(TOPICO_STATUS, "online", true);
  } else {
    Serial.print(" falhou, rc=");
    Serial.println(mqtt.state());
    delay(2000);
  }
}

void loop() {
  conectarWiFi();
  conectarMQTT();
  mqtt.loop();

  if (millis() - ultimoEnvio < INTERVALO_MS) return;
  ultimoEnvio = millis();

  float distancia = medirDistanciaFiltrada();

  if (distancia < 0) {
    Serial.println("Sem leitura do sensor");
    mqtt.publish(TOPICO_LEITURA, "{\"erro\":\"sem_leitura\"}");
    return;
  }

  char payload[48];
  snprintf(payload, sizeof(payload), "{\"distancia_cm\":%.2f}", distancia);
  mqtt.publish(TOPICO_LEITURA, payload);

  float alturaAgua = ALTURA_SENSOR_FUNDO - distancia;
  if (alturaAgua < 0) alturaAgua = 0;

  Serial.print("Distancia ate a agua: ");
  Serial.print(distancia);
  Serial.print(" cm | Altura da agua: ");
  Serial.print(alturaAgua);
  Serial.print(" cm | MQTT: ");
  Serial.println(mqtt.connected() ? "ok" : "desconectado");
}
