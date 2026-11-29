import { agentKeyMachine } from "../apps/server/src/features/agents/state-machine.ts";
import { questionMachine } from "../apps/server/src/features/inbox/state-machine.ts";
import {
  invitationDeliveryMachine,
  invitationMachine,
} from "../apps/server/src/features/invitations/state-machine.ts";
import {
  issueWorkMachine,
  trashMachine,
} from "../apps/server/src/features/projects/state-machine.ts";
import {
  deviceCodeMachine,
  dispatchMachine,
} from "../apps/server/src/features/runners/state-machine.ts";
import { runMachine } from "../apps/server/src/features/runs/state-machine.ts";
import { transferAuthorizationMachine } from "../apps/server/src/features/transfers/state-machine.ts";
import { deliveryMachine } from "../apps/server/src/features/webhooks/state-machine.ts";
import { workSessionMachine } from "../apps/server/src/features/work-sessions/state-machine.ts";
import { storedObjectMachine } from "../apps/server/src/platform/object-state-machine.ts";

/** Every explicit machine rendered into docs/statecharts/README.md. */
export const machines = [
  agentKeyMachine,
  questionMachine,
  invitationMachine,
  invitationDeliveryMachine,
  issueWorkMachine,
  trashMachine,
  dispatchMachine,
  deviceCodeMachine,
  runMachine,
  transferAuthorizationMachine,
  deliveryMachine,
  workSessionMachine,
  storedObjectMachine,
];
