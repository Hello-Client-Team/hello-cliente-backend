import express, { type Request, type Response } from "express";
import { db } from "../config/database.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { uuid } from "../validators/common.js";
import { AppError, notFound } from "../shared/errors.js";
import { coverReadUrl, publishProjectEvent, uploadCover } from "../integrations/azure-storage.js";

const allowedTypes = ["image/png", "image/jpeg", "image/webp"] as const;

/** Confere a assinatura do arquivo: o Content-Type informado precisa bater com o conteúdo real. */
function matchesSignature(type: string, data: Buffer) {
  if (type === "image/png") return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === "image/jpeg") return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (type === "image/webp") return data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

/** Corpo binário da imagem, limitado por AZURE_COVER_MAX_BYTES (padrão 2 MB). */
export const coverBody = express.raw({ type: [...allowedTypes], limit: env.AZURE_COVER_MAX_BYTES });

export const coverController = {
  /** PUT /developer/projects/:id/cover — o dev envia a capa de um projeto próprio. */
  upload: async (req: Request, res: Response) => {
    const id = uuid.parse(req.params.id);
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (!allowedTypes.includes(type as (typeof allowedTypes)[number]))
      throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Envie uma imagem PNG, JPEG ou WebP.");
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0)
      throw new AppError(400, "EMPTY_FILE", "Arquivo de imagem vazio.");
    if (!matchesSignature(type, data))
      throw new AppError(422, "INVALID_IMAGE", "O conteúdo não corresponde ao tipo de imagem informado.");
    // Filtra pelo dono para evitar IDOR: só o desenvolvedor do projeto envia a capa.
    const project = await db.project.findFirst({ where: { id, developerId: req.actor!.id }, select: { id: true } });
    if (!project) throw notFound();
    const saved = await uploadCover(id, data, type, req.actor!.id);
    let messageId: string | null = null;
    try {
      messageId = await publishProjectEvent({ type: "PROJECT_COVER_UPLOADED", projectId: id, actorId: req.actor!.id });
    } catch {
      // A capa já foi gravada; a falha da fila não desfaz o upload, só fica registrada.
      logger.error({ projectId: id }, "queue_publish_failed");
    }
    res.status(201).json({ data: { ...saved, size: data.length, contentType: type, eventMessageId: messageId } });
  },

  /** GET /projects/:id/cover — vitrine: redireciona para uma URL SAS temporária, só para projetos aprovados. */
  read: async (req: Request, res: Response) => {
    const id = uuid.parse(req.params.id);
    const project = await db.project.findFirst({ where: { id, status: "APPROVED" }, select: { id: true } });
    if (!project) throw notFound();
    const url = await coverReadUrl(id);
    if (!url) throw new AppError(404, "COVER_NOT_FOUND", "Projeto sem imagem de capa.");
    res.setHeader("Cache-Control", "private, max-age=300");
    // A vitrine (outra origem) exibe a capa em <img>; o helmet bloquearia com CORP same-origin.
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.redirect(302, url);
  },
};
