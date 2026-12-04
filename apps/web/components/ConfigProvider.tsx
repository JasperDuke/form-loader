"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { loadConfig, saveAdditionalPayload, saveConfig } from "@/lib/config";
import type { AppConfig, PayloadPair } from "@/lib/types";
import type { Panel } from "@/lib/workspace";
import { ConfigModal } from "./ConfigModal";
import { AdditionalPayloadModal } from "./AdditionalPayloadModal";

type Context = {
  name: string;
  config: AppConfig;
  open: boolean;
  payloadOpen: boolean;
  setOpen: (open: boolean) => void;
  setPayloadOpen: (open: boolean) => void;
  persist: (config: AppConfig) => Promise<void>;
  persistPayload: (pairs: PayloadPair[]) => Promise<void>;
};
const ConfigContext = createContext<Context | null>(null);
export function useConfig() {
  const ctx = useContext(ConfigContext);
  if (!ctx) throw new Error("Select a panel first.");
  return ctx;
}
export function PanelSettings({ panel, onSaved }: { panel: Panel; onSaved: () => Promise<void> }) {
  const [mode, setMode] = useState<"config" | "payload" | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    if (mode) {
      loadConfig(panel.id)
        .then((c) => {
          if (active) setConfig(c);
        })
        .catch((e) => {
          if (active) {
            setError(e.message);
            setMode(null);
          }
        });
    }
    return () => {
      active = false;
    };
  }, [mode, panel.id]);
  function close() {
    setMode(null);
    setConfig(null);
  }
  return (
    <div className="panel-settings">
      <button
        className="secondary"
        onClick={() => {
          setError("");
          setMode("config");
        }}
      >
        Destinations
      </button>
      <button
        className="secondary"
        onClick={() => {
          setError("");
          setMode("payload");
        }}
      >
        Extra payload
      </button>
      {mode && !config && <small role="status">Loading settings…</small>}
      {error && <span role="alert">{error}</span>}
      {mode && config && (
        <ConfigContext.Provider
          value={{
            name: panel.name,
            config,
            open: mode === "config",
            payloadOpen: mode === "payload",
            setOpen: close,
            setPayloadOpen: close,
            persist: async (next) => {
              await saveConfig(next, panel.id);
              await onSaved();
              close();
            },
            persistPayload: async (pairs) => {
              await saveAdditionalPayload(pairs, panel.id);
              close();
            },
          }}
        >
          <ConfigModal />
          <AdditionalPayloadModal />
        </ConfigContext.Provider>
      )}
    </div>
  );
}
