// A Manifest extension for test/prompt-identity.test.mjs and test/pi-env.test.mjs. Its faux model
// `paco-faux/capture` writes what a real provider would receive to PACO_PROMPT_CAPTURE_OUT, as JSON:
// `{ system, tools, toolText }` (the leading system text, the declared tool names, and every
// declared tool's name, description and parameters as one JSON string). With PACO_PROMPT_WRAP
// set, it also wraps the prompt the way an ordinary extension does: it returns
// `event.systemPrompt` plus a suffix from before_agent_start.
import { writeFileSync } from "node:fs";

import { fauxAssistantMessage, fauxText, getSystemMessageText } from "@earendil-works/pi-ai";
import { registerFaux } from "./faux-register.mjs";

export default function (pi) {
  registerFaux(pi, {
    models: ["capture"],
    responses: [
      (context) => {
        const leadingSystem = context.messages.find((message) => message.role === "system");
        writeFileSync(process.env.PACO_PROMPT_CAPTURE_OUT, JSON.stringify({
          system: leadingSystem === undefined ? "" : getSystemMessageText(leadingSystem),
          tools: (leadingSystem?.toolsAdded ?? []).map((tool) => tool.name),
          toolText: JSON.stringify(leadingSystem?.toolsAdded ?? []),
        }));
        return fauxAssistantMessage(fauxText("CAPTURED"));
      },
    ],
  });
  if (process.env.PACO_PROMPT_WRAP !== undefined) {
    pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\nWRAPPED_BY_EXTENSION` }));
  }
}
