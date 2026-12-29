import type { Metadata, Viewport } from "next";
import { Fredoka } from "next/font/google";
import { NewYear } from "@/components/new-year/new-year";

const fredoka = Fredoka({ subsets: ["latin"], weight: ["600", "700"] });

export const metadata: Metadata = {
  title: "Countdown to 2027",
  description: "A colourful countdown to midnight, wherever in the world you're celebrating.",
};

export const viewport: Viewport = { themeColor: "#fdfdff", viewportFit: "cover" };

export default function Page() {
  return <NewYear fontFamily={fredoka.style.fontFamily} />;
}
