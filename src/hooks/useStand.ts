import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { httpBase, wsUrl } from "../config";
import {
  isEvent,
  isTelemetry,
  type AnglePoint,
  type Command,
  type ConfigApplyResponse,
  type ConnStatus,
  type StandEvent,
  type StandState,
  type Telemetry,
} from "../types";
import { stateMeta } from "../standLogic";
import type { StandObserver } from "../coord/useCoordinator";

// Одна запись в экранном журнале событий.
export interface LogEntry {
  id: number;
  ts: number; // время по часам клиента, мс
  kind: "state" | "cycle" | "done" | "error" | "sys" | "cmd" | "ack" | "lock" | "user";
  text: string;
}

export interface UseStand {
  status: ConnStatus;
  telemetry: Telemetry | null;
  /** Скользящая история угла для графика (от старых к новым). */
  history: AnglePoint[];
  log: LogEntry[];
  /** Отправить текстовый кадр команды по WS (при закрытом сокете - откат на REST). */
  send: (cmd: Command) => void;
  /** POST обновлённых параметров цикла на стенд; возвращает разобранный ответ. */
  sendConfig: (
    cycles: number,
    dwellMs: number,
    speedUs: number,
    amplitudeDeg: number,
  ) => Promise<ConfigApplyResponse | null>;
  /** Принудительно выполнить немедленное (пере)подключение к `host`. */
  reconnect: () => void;
  /** Добавить строку в экранный журнал (например, действия других людей). */
  note: (kind: LogEntry["kind"], text: string) => void;
}

const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 15000;
// Попытка подключения, которая за этот бюджет не открывается и не закрывается,
// считается неудачной и разрывается, чтобы не висеть на ~40-секундном TCP-таймауте
// браузера (что выглядит для оператора как застывшая строка "Подключение…").
const CONNECT_TIMEOUT = 6000;
// Скользящее окно графика. При ~5 Гц 600 точек ≈ 2 минуты истории.
const HISTORY_MAX = 600;
const LOG_MAX = 300;
// Если стенд закрыл сокет быстрее этого после открытия и не прислал ни одного
// кадра - почти наверняка сработал лимит клиентов прошивки (NET_MAX_WS_CLIENTS):
// прошивка принимает подключение и тут же его закрывает.
const INSTANT_CLOSE_MS = 2000;

/**
 * Владеет WebSocket-соединением со стендом и предоставляет реактивную телеметрию,
 * журнал событий, буфер истории угла для графика и отправитель команд.
 * Переподключается с экспоненциальной задержкой. Смена `host` разрывает соединение
 * и переподключается заново.
 */
export function useStand(host: string, observer?: StandObserver): UseStand {
  const [status, setStatus] = useState<ConnStatus>("disconnected");
  const [telemetry, setTelemetry] = useState<Telemetry | null>(null);
  const [history, setHistory] = useState<AnglePoint[]>([]);
  const [log, setLog] = useState<LogEntry[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<number | null>(null);
  const reconnectDelay = useRef<number>(RECONNECT_MIN);
  const manualClose = useRef<boolean>(false);
  const logId = useRef<number>(0);
  // Начало отсчёта для оси X графика, чтобы uPlot видел небольшие стабильные числа.
  const t0 = useRef<number>(Date.now());

  // Индикация хода подключения, намеренно спокойная и единообразная:
  //   attemptRef - счётчик попыток, показываемый в журнале ("Попытка N")
  //   liveId     - id ЕДИНСТВЕННОЙ строки журнала, обновляемой на месте, чтобы
  //                попытка и её итог использовали одну строку, а не засоряли журнал.
  const attemptRef = useRef<number>(0);
  const liveId = useRef<number | null>(null);
  const connectTimeout = useRef<number | null>(null);
  // Наблюдатель (серверный журнал) хранится в ref, чтобы не пересоздавать connect().
  const observerRef = useRef<StandObserver | undefined>(observer);
  observerRef.current = observer;

  const pushLog = useCallback((kind: LogEntry["kind"], text: string) => {
    setLog((prev) => {
      const next = prev.concat({
        id: logId.current++,
        ts: Date.now(),
        kind,
        text,
      });
      return next.length > LOG_MAX ? next.slice(next.length - LOG_MAX) : next;
    });
  }, []);

  // Обновить закреплённую "живую" строку на месте (или создать её). Используется
  // для статуса подключения / ожидания повтора, чтобы не переполнять журнал.
  const setLive = useCallback((kind: LogEntry["kind"], text: string) => {
    setLog((prev) => {
      if (liveId.current !== null) {
        const idx = prev.findIndex((e) => e.id === liveId.current);
        if (idx !== -1) {
          const copy = prev.slice();
          copy[idx] = { ...copy[idx], kind, text };
          return copy;
        }
      }
      const id = logId.current++;
      liveId.current = id;
      const next = prev.concat({ id, ts: Date.now(), kind, text });
      return next.length > LOG_MAX ? next.slice(next.length - LOG_MAX) : next;
    });
  }, []);

  const commitLive = useCallback(() => {
    liveId.current = null;
  }, []);

  const clockAt = (ms: number): string => {
    const d = new Date(ms);
    const p2 = (n: number) => (n < 10 ? "0" : "") + n;
    return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  };

  const handleTelemetry = useCallback((t: Telemetry) => {
    setTelemetry(t);
    setHistory((prev) => {
      const point: AnglePoint = {
        t: (Date.now() - t0.current) / 1000,
        deg: Number(t.bend_angle_deg) || 0,
      };
      const next = prev.concat(point);
      return next.length > HISTORY_MAX
        ? next.slice(next.length - HISTORY_MAX)
        : next;
    });
  }, []);

  const handleEvent = useCallback(
    (ev: StandEvent) => {
      // Ack команды: прошивка присылает detail вида "<CMD>:ok" или
      // "<CMD>:ignored_<STATE>". Выводится читаемой строкой принятия/отклонения.
      if (ev.event === "ack") {
        const [cmd, result] = (ev.detail ?? "").split(":");
        let text: string;
        if (result === "ok") {
          text = `${cmd} принята`;
        } else if (result?.startsWith("ignored")) {
          const stateTok = result.replace("ignored_", "");
          const why = stateTok ? stateMeta(stateTok as StandState).label : "неверное состояние";
          text = `${cmd} отклонена (${why})`;
        } else {
          text = `${cmd} · ${result ?? ""}`;
        }
        pushLog("ack", text);
        return;
      }

      // Завершение прогона цикла: detail = "<done>/<target>".
      if (ev.event === "cycle") {
        pushLog("cycle", `Цикл ${ev.detail ?? ""}`);
        return;
      }

      // Прогон завершён полностью.
      if (ev.event === "done") {
        pushLog("done", "Программа циклов завершена");
        return;
      }

      const kind =
        ev.event === "state" || ev.event === "error" ? ev.event : "sys";
      const label = ev.event.toUpperCase();
      pushLog(kind, ev.detail ? `${label} · ${ev.detail}` : label);
    },
    [pushLog],
  );

  const connect = useCallback(() => {
    if (reconnectTimer.current !== null) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    if (connectTimeout.current !== null) {
      clearTimeout(connectTimeout.current);
      connectTimeout.current = null;
    }
    if (wsRef.current) {
      const old = wsRef.current;
      old.onopen = old.onclose = old.onmessage = old.onerror = null;
      try {
        old.close();
      } catch {
        // игнорируется
      }
      wsRef.current = null;
    }
    manualClose.current = false;

    const url = wsUrl();
    const attempt = ++attemptRef.current;
    setStatus("reconnecting");

    setLive("sys", `Попытка ${attempt}: подключение к ${url}…`);

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      failAttempt();
      return;
    }
    wsRef.current = ws;

    const clearConnectTimeout = () => {
      if (connectTimeout.current !== null) {
        clearTimeout(connectTimeout.current);
        connectTimeout.current = null;
      }
    };

    let settled = false;
    let openedAt = 0;
    let gotFrame = false;
    function failAttempt() {
      if (settled) return;
      settled = true;
      clearConnectTimeout();
      if (manualClose.current) return;
      setStatus("reconnecting");
      const delayMs = reconnectDelay.current;
      const nextAt = clockAt(Date.now() + delayMs);
      setLive("sys", `Попытка ${attempt} не удалась. Следующая в ${nextAt}`);
      commitLive();
      reconnectDelay.current = Math.min(delayMs * 1.7, RECONNECT_MAX);
      reconnectTimer.current = window.setTimeout(() => {
        reconnectTimer.current = null;
        connect();
      }, delayMs);
    }

    connectTimeout.current = window.setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
          // игнорируется
        }
        failAttempt();
      }
    }, CONNECT_TIMEOUT);

    ws.onopen = () => {
      settled = true;
      openedAt = Date.now();
      clearConnectTimeout();
      reconnectDelay.current = RECONNECT_MIN;
      setStatus("connected");
      setLive("state", `Подключено (попытка ${attempt})`);
      commitLive();
      attemptRef.current = 0;
    };

    ws.onmessage = (evt) => {
      let msg: unknown;
      try {
        msg = JSON.parse(evt.data as string);
      } catch {
        return;
      }
      gotFrame = true;
      if (isEvent(msg)) {
        handleEvent(msg);
        observerRef.current?.onEvent(msg);
      } else if (isTelemetry(msg)) {
        handleTelemetry(msg);
        observerRef.current?.onTelemetry(msg as unknown as { uptime_ms: number } & Record<string, unknown>);
      }
    };

    ws.onclose = () => {
      // Обнулять только СВОЙ сокет: закрытие старого не должно затирать ссылку на
      // уже созданный новый (иначе следующий connect() его не закроет и живут два
      // сокета - каждое событие приходит дважды).
      if (wsRef.current === ws) wsRef.current = null;
      if (openedAt && !gotFrame && Date.now() - openedAt < INSTANT_CLOSE_MS) {
        pushLog(
          "error",
          "Стенд закрыл соединение сразу после подключения - вероятно, занято максимальное число подключений к стенду (4). Закройте лишние вкладки панели.",
        );
      }
      failAttempt();
    };

    ws.onerror = () => {
      // Далее следует onclose, который через failAttempt() запускает повтор.
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, handleEvent, handleTelemetry, setLive, commitLive, pushLog]);

  useEffect(() => {
    attemptRef.current = 0;
    reconnectDelay.current = RECONNECT_MIN;
    liveId.current = null;
    connect();
    return () => {
      manualClose.current = true;
      if (reconnectTimer.current !== null) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      if (connectTimeout.current !== null) {
        clearTimeout(connectTimeout.current);
        connectTimeout.current = null;
      }
      if (wsRef.current) {
        const old = wsRef.current;
        // Снять обработчики до закрытия: асинхронный onclose старого сокета не
        // должен запускать переподключение после смены хоста / размонтирования.
        old.onopen = old.onclose = old.onmessage = old.onerror = null;
        try {
          old.close();
        } catch {
          // игнорируется
        }
        wsRef.current = null;
      }
      setStatus("disconnected");
    };
  }, [connect]);

  const send = useCallback(
    (cmd: Command) => {
      fetch(`${httpBase()}/v1/command?cmd=${cmd}`, { method: "POST" })
        .then(async (r) => {
          let detail = "";
          try {
            const j = (await r.json()) as { error?: string; accepted?: string };
            detail = j.error ? ` - ${j.error}` : j.accepted ? ` - принято` : "";
          } catch {
            // тело не JSON; игнорируется
          }
          const kind = r.ok ? "cmd" : "error";
          pushLog(kind, `REST ${cmd}: HTTP ${r.status}${detail}`);
        })
        .catch((e) => pushLog("sys", `REST ошибка: ${(e as Error).message}`));
    },
    [host, pushLog],
  );

  const sendConfig = useCallback(
    async (
      cycles: number,
      dwellMs: number,
      speedUs: number,
      amplitudeDeg: number,
    ): Promise<ConfigApplyResponse | null> => {
      try {
        const r = await fetch(
          `${httpBase()}/v1/config?cycles=${cycles}&dwell_ms=${dwellMs}&speed_us=${speedUs}&amplitude_deg=${amplitudeDeg}`,
          { method: "POST" },
        );
        let body: ConfigApplyResponse | null = null;
        try {
          body = (await r.json()) as ConfigApplyResponse;
        } catch {
          // тело не JSON; игнорируется
        }
        if (r.ok && body?.applied) {
          const a = body.applied;
          pushLog(
            "cmd",
            `Конфигурация применена: циклов=${a.cycles} выдержка=${a.dwell_ms}мс скорость=${a.speed_us}мкс амплитуда=${a.amplitude_deg}° (HTTP ${r.status})`,
          );
        } else {
          const detail = body?.detail ? ` - ${body.detail}` : "";
          pushLog("error", `Конфигурация отклонена: HTTP ${r.status} ${body?.error ?? ""}${detail}`);
        }
        return body;
      } catch (e) {
        pushLog("error", `Ошибка запроса конфигурации: ${(e as Error).message}`);
        return null;
      }
    },
    [host, pushLog],
  );

  const reconnect = useCallback(() => {
    reconnectDelay.current = RECONNECT_MIN;
    attemptRef.current = 0;
    commitLive();
    connect();
  }, [connect, commitLive]);

  return useMemo(
    () => ({ status, telemetry, history, log, send, sendConfig, reconnect, note: pushLog }),
    [status, telemetry, history, log, send, sendConfig, reconnect, pushLog],
  );
}
