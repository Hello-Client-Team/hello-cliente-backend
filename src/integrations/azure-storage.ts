import { BlobSASPermissions, BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import { QueueServiceClient, type QueueClient } from "@azure/storage-queue";
import { env } from "../config/env.js";
import { telemetry } from "../config/telemetry.js";
import { AppError } from "../shared/errors.js";

/**
 * Azure Storage do Hello Cliente.
 * - Blob Storage: container privado com a imagem de capa de cada projeto (projetos/{id}/capa).
 *   A leitura pública é feita por URL SAS de curta duração, nunca por acesso anônimo ao container.
 * - Queue Storage: fila de eventos de projeto consumida pelo worker (storage-queue.worker.ts).
 */
let container: ContainerClient | undefined;
let queue: QueueClient | undefined;
let poison: QueueClient | undefined;

export const storageEnabled = () => Boolean(env.AZURE_STORAGE_CONNECTION_STRING);

function unavailable(): never {
  throw new AppError(503, "STORAGE_UNAVAILABLE", "Armazenamento de arquivos indisponível.");
}

function blobs() {
  if (!env.AZURE_STORAGE_CONNECTION_STRING) unavailable();
  container ??= BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING).getContainerClient(
    env.AZURE_STORAGE_CONTAINER,
  );
  return container;
}

export function queues() {
  if (!env.AZURE_STORAGE_CONNECTION_STRING) unavailable();
  const service = QueueServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING);
  queue ??= service.getQueueClient(env.AZURE_STORAGE_QUEUE);
  poison ??= service.getQueueClient(`${env.AZURE_STORAGE_QUEUE}-poison`);
  return { queue, poison };
}

const coverName = (projectId: string) => `projetos/${projectId}/capa`;

export async function uploadCover(projectId: string, data: Buffer, contentType: string, developerId: string) {
  const blob = blobs().getBlockBlobClient(coverName(projectId));
  const result = await telemetry.dependency(env.AZURE_STORAGE_CONTAINER, "blob.upload", () =>
    blob.uploadData(data, {
      blobHTTPHeaders: { blobContentType: contentType, blobCacheControl: "public, max-age=300" },
      metadata: { projectid: projectId, developerid: developerId },
    }),
  );
  telemetry.metric("capa_bytes", data.length);
  return { blobName: coverName(projectId), versionId: result.versionId ?? null, etag: result.etag ?? null };
}

/** URL de leitura temporária (SAS somente leitura, 10 minutos) ou null se o projeto não tem capa. */
export async function coverReadUrl(projectId: string) {
  const blob = blobs().getBlobClient(coverName(projectId));
  const exists = await telemetry.dependency(env.AZURE_STORAGE_CONTAINER, "blob.exists", () => blob.exists());
  if (!exists) return null;
  return blob.generateSasUrl({
    permissions: BlobSASPermissions.parse("r"),
    startsOn: new Date(Date.now() - 60_000),
    expiresOn: new Date(Date.now() + 10 * 60_000),
  });
}

export async function coverProperties(projectId: string) {
  const blob = blobs().getBlobClient(coverName(projectId));
  return telemetry.dependency(env.AZURE_STORAGE_CONTAINER, "blob.properties", () => blob.getProperties());
}

export type ProjectEvent = {
  type: "PROJECT_SUBMITTED" | "PROJECT_UPDATED" | "PROJECT_COVER_UPLOADED";
  projectId: string;
  actorId: string;
  occurredAt: string;
};

/** Publica um evento na fila. A mensagem vai em Base64, formato padrão do Azure Functions e do portal. */
export async function publishProjectEvent(event: Omit<ProjectEvent, "occurredAt">) {
  const body: ProjectEvent = { ...event, occurredAt: new Date().toISOString() };
  const { queue: q } = queues();
  const sent = await telemetry.dependency(env.AZURE_STORAGE_QUEUE, "queue.send", () =>
    q.sendMessage(Buffer.from(JSON.stringify(body)).toString("base64")),
  );
  telemetry.event("evento_publicado", { tipo: body.type, projectId: body.projectId });
  return sent.messageId;
}
