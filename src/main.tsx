import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { DockerWindow } from "./DockerWindow";
import { ThemeProvider } from "./themes";
import "./i18n";
import "./index.css";

function currentWindowLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return "main";
  }
}

const isDockerWindow = currentWindowLabel() === "docker";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ThemeProvider>{isDockerWindow ? <DockerWindow /> : <App />}</ThemeProvider>
  </React.StrictMode>
);
