// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowDown, Check, Copy, Square, Terminal } from "lucide-react";
import { consoleLineSeverity, linesForConsoleSession, mergeConsoleLines } from "../features/console/model";
import { Button } from "../components/ui/Button";
import type { Instance, MinecraftConsoleSession, MinecraftExited, MinecraftOutput } from "../types/instance";

function formatTimestamp(timestamp: number) {
  return new Date(timestamp * 1000).toLocaleTimeString();
}

export function MinecraftConsole() {
  const windowLabel = getCurrentWindow().label;
  const instanceFromLabel = windowLabel.startsWith("minecraft-console-instance-")
    ? windowLabel.slice("minecraft-console-instance-".length)
    : null;
  const sessionFromLabel = windowLabel.startsWith("minecraft-console-") && !instanceFromLabel
    ? windowLabel.slice("minecraft-console-".length)
    : null;
  const [session, setSession] = useState<MinecraftConsoleSession | null>(null);
  const [instance, setInstance] = useState<Instance | null>(null);
  const [lines, setLines] = useState<MinecraftOutput[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [initializationStatus, setInitializationStatus] = useState("Mounting console interface…");
  const [copyState, setCopyState] = useState<"idle" | "copied">("idle");
  const [showLatest, setShowLatest] = useState(false);
  const outputRef = useRef<HTMLDivElement>(null);
  const linesRef = useRef<MinecraftOutput[]>([]);
  const sessionRef = useRef<MinecraftConsoleSession | null>(null);
  const pendingLinesRef = useRef<MinecraftOutput[]>([]);
  const firstEventLoggedRef = useRef(false);
  const firstRenderedLineLoggedRef = useRef(false);
  const atBottomRef = useRef(true);

  const updateSession = (next: MinecraftConsoleSession) => {
    const existingLines = sessionRef.current?.sessionId === next.sessionId ? linesRef.current : [];
    sessionRef.current = next;
    setSession(next);
    const matchingPending = pendingLinesRef.current.filter((line) => line.sessionId === next.sessionId);
    pendingLinesRef.current = pendingLinesRef.current.filter((line) => line.sessionId !== next.sessionId);
    const merged = mergeConsoleLines(next.logs, [...existingLines, ...matchingPending]);
    linesRef.current = merged;
    setLines(merged);
  };

  const loadForWindow = async () => {
    const next = await invoke<MinecraftConsoleSession | null>("get_minecraft_console_session", { windowLabel });
    if (!next) {
      if (!instanceFromLabel) {
        throw new Error("The retained Minecraft console session is unavailable. Close this window and reopen Console from the instance overview.");
      }
      console.info("Minecraft console initialized without a launch session.", { windowLabel });
      return;
    }
    console.info("Minecraft console session resolved.", {
      windowLabel,
      sessionId: next.sessionId,
      state: next.state,
      historicalLines: next.logs.length,
    });
    updateSession(next);
    setInitializationStatus("Console ready");
  };

  useEffect(() => {
    let active = true;
    let unlisteners: Array<() => void> = [];
    const updateLines = (incoming: MinecraftOutput[]) => {
      const currentSession = sessionRef.current;
      if (!currentSession) {
        const forWindow = incoming.filter((line) => {
          if (sessionFromLabel) return line.sessionId.replace(/-/g, "") === sessionFromLabel;
          if (instanceFromLabel) return line.instanceId.replace(/-/g, "") === instanceFromLabel;
          return false;
        });
        if (!forWindow.length) return;
        pendingLinesRef.current = mergeConsoleLines(pendingLinesRef.current, forWindow);
        if (!firstEventLoggedRef.current) {
          firstEventLoggedRef.current = true;
          console.info("Minecraft console received output before session resolution.", {
            sessionId: forWindow[0].sessionId,
            stream: forWindow[0].stream,
          });
        }
        return;
      }
      const matching = linesForConsoleSession(incoming, currentSession.sessionId);
      if (!matching.length) return;
      if (!firstEventLoggedRef.current) {
        firstEventLoggedRef.current = true;
        console.info("Minecraft console received its first live output.", {
          sessionId: currentSession.sessionId,
          stream: matching[0].stream,
        });
      }
      const merged = mergeConsoleLines(linesRef.current, matching);
      linesRef.current = merged;
      setLines(merged);
    };
    const subscriptions = (async () => {
      const stops: Array<() => void> = [];
      try {
        stops.push(await listen<MinecraftOutput>("minecraft-output", (event) => updateLines([event.payload])));
        stops.push(await listen<{ instanceId: string; sessionId?: string }>("minecraft-launching", (event) => {
          const sameInstance = instanceFromLabel && event.payload.instanceId.replace(/-/g, "") === instanceFromLabel;
          const sameSession = sessionFromLabel && event.payload.sessionId?.replace(/-/g, "") === sessionFromLabel;
          if (sameInstance || sameSession) {
            void loadForWindow().catch((reason: unknown) => setError(typeof reason === "string" ? reason : "Unable to load the Minecraft console session."));
          }
        }));
        stops.push(await listen<{ instanceId: string; sessionId: string }>("minecraft-started", (event) => {
          const sameInstance = instanceFromLabel && event.payload.instanceId.replace(/-/g, "") === instanceFromLabel;
          const sameSession = event.payload.sessionId === sessionRef.current?.sessionId
            || Boolean(sessionFromLabel && event.payload.sessionId.replace(/-/g, "") === sessionFromLabel);
          if (sameInstance || sameSession) {
            void loadForWindow().catch((reason: unknown) => setError(typeof reason === "string" ? reason : "Unable to load the Minecraft console session."));
          }
        }));
        stops.push(await listen<{ instanceId: string; sessionId: string; message: string }>("minecraft-session-failed", (event) => {
          if (event.payload.sessionId === sessionRef.current?.sessionId) {
            void loadForWindow().catch((reason: unknown) => setError(typeof reason === "string" ? reason : "Unable to load the final Minecraft session status."));
          } else if (
            (instanceFromLabel && event.payload.instanceId.replace(/-/g, "") === instanceFromLabel)
            || (sessionFromLabel && event.payload.sessionId.replace(/-/g, "") === sessionFromLabel)
          ) {
            void loadForWindow().catch((reason: unknown) => setError(typeof reason === "string" ? reason : "Unable to load the final Minecraft session status."));
          }
        }));
        stops.push(await listen<{ instanceId: string; sessionId?: string }>("minecraft-stopping", (event) => {
          if (event.payload.sessionId && event.payload.sessionId === sessionRef.current?.sessionId) {
            setSession((current) => current ? { ...current, state: "stopping" } : current);
          }
        }));
        stops.push(await listen<MinecraftExited>("minecraft-exited", (event) => {
          if (event.payload.sessionId === sessionRef.current?.sessionId) {
            void loadForWindow().catch((reason: unknown) => setError(typeof reason === "string" ? reason : "Unable to refresh the final Minecraft session status."));
          }
        }));
        return stops;
      } catch (reason) {
        stops.forEach((stop) => stop());
        throw reason;
      }
    })();

    void subscriptions.then(async (stops) => {
      if (!active) {
        stops.forEach((stop) => stop());
        return;
      }
      unlisteners = stops;
      console.info("Minecraft console event subscriptions ready.", { windowLabel, listeners: stops.length });
      setInitializationStatus("Event stream connected; loading session…");
      try {
        if (instanceFromLabel) {
          const instances = await invoke<Instance[]>("get_instances");
          if (!active) return;
          setInstance(instances.find((item) => item.id.replace(/-/g, "") === instanceFromLabel) ?? null);
        }
        if (!active) return;
        await loadForWindow();
        if (active) setInitializationStatus("Console ready");
      } catch (reason) {
        console.error("Minecraft console initialization failed.", reason);
        if (active) {
          setError(reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Unable to load Minecraft console information.");
          setInitializationStatus("Console initialization failed");
        }
      }
    }).catch((reason: unknown) => {
      console.error("Minecraft console event subscription failed.", reason);
      if (active) {
        setError(reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Unable to subscribe to Minecraft console output.");
        setInitializationStatus("Event subscription failed");
      }
    });
    return () => {
      active = false;
      unlisteners.forEach((stop) => stop());
    };
  }, [instanceFromLabel, sessionFromLabel, windowLabel]);

  useEffect(() => {
    console.info("Minecraft console React component mounted.", { windowLabel });
    setInitializationStatus("Console interface mounted; subscribing to output…");
    console.info("Minecraft console layout rendered.", { windowLabel });
  }, [windowLabel]);

  useEffect(() => {
    if (!lines.length || firstRenderedLineLoggedRef.current) return;
    firstRenderedLineLoggedRef.current = true;
    console.info("Minecraft console rendered its first line.", {
      sessionId: lines[0].sessionId,
      sequence: lines[0].sequence,
    });
  }, [lines]);

  useLayoutEffect(() => {
    if (!atBottomRef.current) {
      setShowLatest(true);
      return;
    }
    const output = outputRef.current;
    if (output) output.scrollTop = output.scrollHeight;
    setShowLatest(false);
  }, [lines]);

  const errors = useMemo(() => lines.filter((line) => consoleLineSeverity(line) === "error").length, [lines]);
  const warnings = useMemo(() => lines.filter((line) => consoleLineSeverity(line) === "warning").length, [lines]);

  const copyConsole = async () => {
    try {
      await navigator.clipboard.writeText(lines.map((line) => `${formatTimestamp(line.timestamp)} [${line.stream}] ${line.line}`).join("\n"));
      setCopyState("copied");
      window.setTimeout(() => setCopyState("idle"), 1600);
    } catch {
      setError("Clipboard access was denied. Select and copy the console text instead.");
    }
  };

  const stopSession = async () => {
    if (!session) return;
    try {
      await invoke("stop_minecraft_console_session", { sessionId: session.sessionId });
      setSession((current) => current ? { ...current, state: "stopping" } : current);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to stop this Minecraft session.");
    }
  };

  const name = session?.instanceName ?? instance?.name ?? "Minecraft";
  const version = session?.minecraftVersion ?? instance?.minecraftVersion;
  const loader = session?.loader ?? instance?.loader;
  const state = session?.state ?? "no session";

  return (
    <main className="minecraft-console-window">
      <header className="minecraft-console-header">
        <div className="minecraft-console-title">
          <Terminal size={17} aria-hidden="true" />
          <div><strong>{name}</strong><span>{version ? `Minecraft ${version} · ${loader ?? "Vanilla"}` : "Instance console"}</span></div>
        </div>
        <div className="minecraft-console-state" data-state={state}>{state}</div>
        <div className="minecraft-console-actions">
          {session && ["running", "stopping"].includes(session.state)
            ? <Button type="button" variant="danger" icon={<Square size={14} />} onClick={() => void stopSession()} disabled={session.state === "stopping"}>Stop</Button>
            : null}
          <Button type="button" variant="secondary" icon={copyState === "copied" ? <Check size={14} /> : <Copy size={14} />} onClick={() => void copyConsole()}>{copyState === "copied" ? "Copied" : "Copy Console"}</Button>
        </div>
      </header>
      <div className={`minecraft-console-initialization${error ? " is-error" : ""}`} role={error ? "alert" : "status"}>
        <span>{initializationStatus}</span>{error ? <span>{error}</span> : null}
      </div>
      {error ? <p className="minecraft-console-error" role="alert">{error}</p> : null}
      <section
        className="minecraft-console-output"
        aria-label="Minecraft console output"
        ref={outputRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 36;
          if (atBottomRef.current) setShowLatest(false);
        }}
      >
        {lines.map((line) => {
          const severity = consoleLineSeverity(line);
          return <div className="minecraft-console-line" data-severity={severity} key={`${line.sessionId}:${line.sequence}`}>
            <time>{formatTimestamp(line.timestamp)}</time><span className="minecraft-console-stream">[{line.stream}]</span><span>{line.line}</span>
          </div>;
        })}
        {!lines.length ? <div className="minecraft-console-empty">
          <Terminal size={22} />
          <strong>{session
            ? ["starting", "running", "stopping"].includes(session.state) ? "Waiting for Minecraft output" : "No output captured"
            : "No launch session yet"}</strong>
          <span>{session
            ? ["starting", "running", "stopping"].includes(session.state) ? "Output from this session will appear here." : "This session ended without captured output."
            : "Launch this instance to capture its console output."}</span>
        </div> : null}
      </section>
      {showLatest ? <button type="button" className="minecraft-console-latest" onClick={() => {
        atBottomRef.current = true;
        if (outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
        setShowLatest(false);
      }}><ArrowDown size={14} />Latest output</button> : null}
      <footer className="minecraft-console-footer">
        <span>{session?.capturedLineCount ?? lines.length} lines captured</span><span className="console-counter-error">Errors: {errors}</span><span className="console-counter-warning">Warnings: {warnings}</span>
        <span className="minecraft-console-footer-state">{state}{session?.exitCode !== null && session?.exitCode !== undefined ? ` · Exit code ${session.exitCode}` : ""}</span>
      </footer>
    </main>
  );
}
