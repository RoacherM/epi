// Faux model that streams slowly, so a test can abort mid-response.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { registerFaux } from "./faux-register.mjs";

export default function (pi) {
  const words = Number(process.env.PACO_FAUX_SLOW_WORDS) || 400;
  const long = Array.from({ length: words }, (_, index) => `word${index}`).join(" ");
  registerFaux(pi, {
    models: ["slow"],
    tokensPerSecond: 20,
    responses: [fauxAssistantMessage(`SLOW-START ${long} SLOW-END`), fauxAssistantMessage("SECOND-REPLY")],
  });
}
