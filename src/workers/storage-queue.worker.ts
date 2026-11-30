import { z } from "zod";
import { logger } from "../config/logger.js";
import { telemetry } from "../config/telemetry.js";
import { coverProperties, queues } from "../integrations/azure-storage.js";

/**
 * Consumidor da fila "eventos-projetos" (Azure Queue Storage).
 * - Lê até 16 mensagens por vez com visibilidade de 60 s: se o worker cair, a mensagem volta para a fila.
 * - Mensagem processada é apagada; após 5 tentativas vai para a fila "-poison" para análise manual.
 */
const event = z.object({
  type: z.enum(["PROJECT_SUBMITTED", "PROJECT_UPDATED", "PROJECT_COVER_UPLOADED"]),
  projectId: z.string().uuid(),
  actorId: z.string().uuid(),
  occurredAt: z.string(),
});
const MAX_DEQUEUE = 5;

async function handle(data: z.infer<typeof event>) {
  if (data.type === "PROJECT_COVER_UPLOADED") {
    const props = await coverProperties(data.projectId);
    logger.info(
      { projectId: data.projectId, bytes: props.contentLength, contentType: props.contentType, versionId: props.versionId },
      "cover_registered",
    );
  } else {
    logger.info({ projectId: data.projectId, type: data.type }, "project_event_received");
  }
  telemetry.event("evento_processado", { tipo: data.type, projectId: data.projectId });
}

export async function pollProjectEvents() {
  const { queue, poison } = queues();
  const batch = await telemetry.dependency(queue.name, "queue.receive", () =>
    queue.receiveMessages({ numberOfMessages: 16, visibilityTimeout: 60 }),
  );
  for (const message of batch.receivedMessageItems) {
    try {
      const data = event.parse(JSON.parse(Buffer.from(message.messageText, "base64").toString("utf8")));
      await handle(data);
      await queue.deleteMessage(message.messageId, message.popReceipt);
    } catch {
      logger.error({ messageId: message.messageId, dequeueCount: message.dequeueCount }, "queue_message_failed");
      if (message.dequeueCount >= MAX_DEQUEUE) {
        await poison.sendMessage(message.messageText);
        await queue.deleteMessage(message.messageId, message.popReceipt);
        telemetry.event("evento_poison", { messageId: message.messageId });
      }
    }
  }
  return batch.receivedMessageItems.length;
}
