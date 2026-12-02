import { useCallback, useEffect, useRef, useState } from "react";
import { INSTALLATION } from "./config";
import { useStandAccess } from "./hooks/useStandAccess";
import { useStand, type LogEntry } from "./hooks/useStand";
import { useTheme } from "./hooks/useTheme";
import { useCoordinator } from "./coord/useCoordinator";
import type { Command } from "./types";
import { Header } from "./components/Header";
import { LockBar } from "./components/LockBar";
import { Toasts } from "./components/Toasts";
import { LogArchive } from "./components/LogArchive";
import { ControlsCard } from "./components/ControlsCard";
import { StatusCard } from "./components/StatusCard";
import { AngleDial } from "./components/AngleDial";
import { CycleCard } from "./components/CycleCard";
import { CycleConfigCard } from "./components/CycleConfigCard";
import { AngleChart } from "./components/AngleChart";
import { EventLog } from "./components/EventLog";

export default function App() {
  const { theme, toggle } = useTheme();
  const host = INSTALLATION;
  const access = useStandAccess();
  const [archiveOpen, setArchiveOpen] = useState(false);

  // Канал управления + серверный журнал. Записи общего журнала (кто что сделал)
  // попадают в экранный журнал через noteRef - useStand создаётся ниже.
  const noteRef = useRef<(kind: LogEntry["kind"], text: string) => void>(() => {});
  const coord = useCoordinator(host, (kind, text) => noteRef.current(kind, text), access.login, access.coordinator);
  const { status, telemetry, history, log, send, sendConfig, note } = useStand(host);
  noteRef.current = note;

  // Связь этой панели со стендом - в серверный журнал (диагностика «у кого не
  // подключалось»).
  const { reportConn, reportCmd, reportConfig } = coord;
  const gate = access.canWrite ? coord.gate : { ...coord.gate, allowed: false, reason: "Нет разрешения на управление" };
  const wasConnected = useRef(false);
  useEffect(() => {
    const connected = status === "connected";
    if (connected !== wasConnected.current) {
      wasConnected.current = connected;
      reportConn(connected);
    }
  }, [status, reportConn]);

  // Команды и параметры уходят на стенд только от владельца канала; каждое
  // действие пишется в серверный журнал и продлевает владение.
  const guardedSend = useCallback(
    (cmd: Command) => {
      if (!gate.allowed || !access.canCommand(cmd)) return;
      if (cmd !== "stop" && !window.confirm("Отправить команду «" + cmd + "»?")) return;
      send(cmd);
      reportCmd(`команда ${cmd.toUpperCase()}`);
    },
    [gate.allowed, access.canCommand, send, reportCmd],
  );

  const guardedConfig = useCallback(
    async (cycles: number, dwellMs: number, speedUs: number, amplitudeDeg: number) => {
      if (!gate.allowed || !access.has("parameters") || !window.confirm("Применить параметры стенда?")) return null;
      const res = await sendConfig(cycles, dwellMs, speedUs, amplitudeDeg);
      const a = res?.applied;
      reportConfig(
        !!a,
        a
          ? `параметры применены: циклов=${a.cycles} выдержка=${a.dwell_ms}мс скорость=${a.speed_us}мкс/шаг амплитуда=${a.amplitude_deg}°`
          : `параметры отклонены стендом (циклов=${cycles} выдержка=${dwellMs} скорость=${speedUs} амплитуда=${amplitudeDeg}): ${res?.error ?? "нет ответа"}${res?.detail ? ` - ${res.detail}` : ""}`,
      );
      return res;
    },
    [gate.allowed, access.has, sendConfig, reportConfig],
  );

  const state = telemetry?.state ?? null;

  return (
    <div className="app">
      <Header
        status={status}
        theme={theme}
        onToggleTheme={toggle}
      />

      <div className="grid">
        {/* Ряд 0: канал управления - кто управляет стендом */}
        {access.canWrite && <LockBar coord={coord} />}

        {/* Ряд 1: статус, прогресс циклов, угол */}
        <StatusCard telemetry={telemetry} />
        <CycleCard telemetry={telemetry} />
        <AngleDial telemetry={telemetry} />

        {/* Ряд 2: управление, параметры цикла */}
        <ControlsCard state={state} onCommand={guardedSend} gate={gate} />
        {/* key={host}: перемонтирование при смене стенда, чтобы карточка параметров
            заново взяла начальные значения из телеметрии нового стенда. */}
        <CycleConfigCard key={host} telemetry={telemetry} onApply={guardedConfig} gate={gate} />

        {/* Ряд 3: график угла, во всю ширину */}
        <AngleChart history={history} theme={theme} />

        {/* Ряд 4: журнал, во всю ширину */}
        <EventLog
          log={log}
          actions={
            <button className="chip small" onClick={() => setArchiveOpen(true)}>
              Архив журналов
            </button>
          }
        />
      </div>

      {archiveOpen && <LogArchive onClose={() => setArchiveOpen(false)} />}
      <Toasts toasts={coord.toasts} onDismiss={coord.dismissToast} />
    </div>
  );
}
