import { useEffect, useState } from "react";

/**
 * True while this window is shown. A minimised window reports `hidden`, and a log
 * stream that keeps pushing lines into React state while nobody can see the window
 * is only cost, so every long-lived reader keys on this and resumes when it is
 * shown again.
 */
export function useWindowVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");

  useEffect(() => {
    const onVisibilityChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  return visible;
}
