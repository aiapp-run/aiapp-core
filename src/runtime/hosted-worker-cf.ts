import { WorkerEntrypoint } from 'cloudflare:workers';
import { createAppScopedCapabilityBridge, D1AppScopedKvStore } from './app-capability-bridge.js';
import hostedWorker, { isD1DatabaseLike, type HostedWorkerEnv } from './hosted-worker.js';

export class AppDataBridge extends WorkerEntrypoint<HostedWorkerEnv, { readonly appId?: string }> {
  async fetch(request: Request): Promise<Response> {
    const appId = this.ctx?.props?.appId;
    if (typeof appId !== 'string' || appId.length === 0) {
      return Response.json({ error: 'invalid_app_id' }, { status: 400 });
    }
    const db = this.env?.CATALOG_DB;
    if (!isD1DatabaseLike(db)) {
      return Response.json({ error: 'app_data_unavailable' }, { status: 503 });
    }
    const bridge = createAppScopedCapabilityBridge({
      appId,
      store: new D1AppScopedKvStore(db),
    });
    return bridge.fetch(request);
  }
}

export default {
  fetch(request: Request, env: HostedWorkerEnv, ctx?: unknown): Promise<Response> {
    return hostedWorker.fetch(request, env, ctx);
  },
  scheduled(event: unknown, env: HostedWorkerEnv): Promise<void> {
    return hostedWorker.scheduled(event, env);
  },
};
