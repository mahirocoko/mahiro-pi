import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerT3Delegation } from '../lib/t3-delegation.ts'
import { registerSessionTasks } from '../lib/session-work/tasks.ts'
import { registerWorkflowHub } from '../lib/workflow-hub.ts'
import { registerYoloControl } from '../lib/yolo-control.ts'

export default function nativeUtilities(pi: ExtensionAPI) {
  registerSessionTasks(pi)
  registerWorkflowHub(pi)
  registerYoloControl(pi)
  registerT3Delegation(pi)
}
