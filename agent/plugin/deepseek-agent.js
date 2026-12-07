// OpenCode plugin entry point. Only one export is allowed here: OpenCode calls every
// exported function of a legacy plugin module, so all helpers live in ./credentials.js.
import { DeepSeekAgentPlugin } from "./credentials.js"

export default { id: "deepseek-agent", server: DeepSeekAgentPlugin }
