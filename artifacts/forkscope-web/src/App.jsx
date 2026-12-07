import { useEffect } from "react";
import Lenis from "lenis";
import UploadedApp from "./App.tsx";
import TgTerminal from "./tg/TgTerminal";

export default function App() {
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return undefined;
    const lenis = new Lenis({ duration: 1.05, smoothWheel: true });
    let frame = 0;
    const raf = (time) => {
      lenis.raf(time);
      frame = window.requestAnimationFrame(raf);
    };
    frame = window.requestAnimationFrame(raf);
    return () => {
      window.cancelAnimationFrame(frame);
      lenis.destroy();
    };
  }, []);

  if (window.location.pathname.startsWith("/tg")) return <TgTerminal />;
  return <UploadedApp />;
}
