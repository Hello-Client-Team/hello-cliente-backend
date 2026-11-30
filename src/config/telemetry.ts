import appInsights from "applicationinsights";
import type { RequestHandler } from "express";
import { env } from "./env.js";

/**
 * Telemetria no Azure Monitor (Application Insights).
 * Requisições, exceções, eventos e dependências do Azure Storage são enviados manualmente,
 * sem coletar corpo, cabeçalhos, cookies ou query strings (mesma regra dos logs).
 */
let client: appInsights.TelemetryClient | undefined;

export function initTelemetry(role: "hello-cliente-api" | "hello-cliente-worker") {
  if (!env.APPLICATIONINSIGHTS_CONNECTION_STRING || client) return client;
  appInsights
    .setup(env.APPLICATIONINSIGHTS_CONNECTION_STRING)
    .setAutoCollectRequests(false)
    .setAutoCollectDependencies(false)
    .setAutoCollectConsole(false)
    .setAutoCollectExceptions(true)
    .setAutoCollectPerformance(true, false)
    .setSendLiveMetrics(true)
    .setInternalLogging(false, false)
    .start();
  client = appInsights.defaultClient;
  client.context.tags[client.context.keys.cloudRole] = role;
  client.commonProperties = { ambiente: env.NODE_ENV };
  return client;
}

export const telemetry = {
  event(name: string, properties?: Record<string, string>) {
    client?.trackEvent({ name, properties });
  },
  metric(name: string, value: number) {
    client?.trackMetric({ name, value });
  },
  exception(error: unknown, properties?: Record<string, string>) {
    if (error instanceof Error) client?.trackException({ exception: error, properties });
  },
  async dependency<T>(target: string, name: string, run: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try {
      const result = await run();
      client?.trackDependency({
        target, name, data: name, dependencyTypeName: "Azure Storage",
        duration: Date.now() - start, resultCode: 0, success: true,
      });
      return result;
    } catch (error) {
      client?.trackDependency({
        target, name, data: name, dependencyTypeName: "Azure Storage",
        duration: Date.now() - start, resultCode: 1, success: false,
      });
      throw error;
    }
  },
  flush() {
    return new Promise<void>((resolve) => (client ? client.flush({ callback: () => resolve() }) : resolve()));
  },
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Registra cada requisição HTTP com um nome de rota estável: caminho sem query string e com os UUIDs
 * trocados por ":id". Assim 401/404 (que não chegam a uma rota) agrupam com as demais e nenhum ID vai para a telemetria.
 */
export const requestTelemetry: RequestHandler = (req, res, next) => {
  if (!client) return next();
  const start = Date.now();
  res.on("finish", () => {
    const route = (req.originalUrl ?? "").split("?")[0].replace(UUID, ":id");
    client!.trackRequest({
      name: `${req.method} ${route}`,
      url: `${env.API_URL}${route}`,
      duration: Date.now() - start,
      resultCode: res.statusCode,
      success: res.statusCode < 500,
      properties: { requestId: String(req.id ?? "") },
    });
  });
  next();
};
