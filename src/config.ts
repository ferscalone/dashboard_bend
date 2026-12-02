export const INSTALLATION = location.pathname.split("/")[1] || "bend";

export const FIRMWARE = {
  cycles: 10, // CYCLES_DEFAULT
  dwellMs: 1000, // DWELL_MS_DEFAULT
  speedUs: 4000, // SPEED_US_DEFAULT (было 1200 - прошивка замедлена, см. CHANGES.md)
  amplitudeDeg: 90, // AMPLITUDE_DEG_DEFAULT
  // bend-разметка: центр (покой) = 90°, крайние точки 0° и 180°.
  bendCenterDeg: 90,
} as const;

// Границы разумности параметров (зеркалируют Config.h; клиент проверяет ими ввод
// до отправки, но авторитет - валидатор прошивки).
export const LIMITS = {
  cyclesMin: 1,
  cyclesMax: 1000000,
  dwellMsMin: 0,
  dwellMsMax: 600000,
  // SPEED_US_MIN = 1000 в прошивке: быстрее мотор без разгона пропускает шаги.
  // Раньше здесь стояло 200 - панель пропускала 200…999, а стенд отвечал 400
  // "speed out of range".
  speedUsMin: 1000,
  speedUsMax: 60000,
  amplitudeMin: 5,
  amplitudeMax: 90,
} as const;

export const httpBase = () => "/" + INSTALLATION + "/device";
export const wsUrl = () => {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return protocol + "//" + location.host + httpBase() + "/ws";
};
