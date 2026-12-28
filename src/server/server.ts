import {createServer} from 'node:http';
import {estimateWithLanguage} from '../agents/strategy-advice.ts';
import type {DashboardInfo} from '../contracts/index.ts';
import {generationModels, noGenerationModels, taxonomy} from '../fleet/taxonomy.ts';
import {loadProvider} from '../models/provider.ts';
import {importExamples} from '../persistence/run-store.ts';
import {attachmentLimits} from '../planning/attachments.ts';
import {sample} from '../planning/scope.ts';
import {answerWithLanguage} from '../reporting/report-questions.ts';
import {Runtime} from '../runtime/runtime.ts';
import {reviewConsent} from '../runtime/consultations.ts';
import {dashboardAssets} from './assets.ts';
import {historyRoutes} from './history.ts';
import {portFor, readBody, replyError, replyTo, sameHost} from './http.ts';
import {controlInput, deletionInput, missionInput, questionInput} from './input.ts';

const assets = dashboardAssets();
const idPattern = '[0-9a-f-]{36}';

export function createDashboard(runtime: Runtime) {
  runtime.liveTrace = true;
  const history = historyRoutes(runtime);
  let starting = false;
  const server = createServer(async (req, res) => {
    const reply = replyTo(res);
    try {
      if (!sameHost(req, portFor(server))) return reply(403, {error: 'ローカル専用'});
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      const route = path.match(new RegExp('^/api/runs/(' + idPattern + ')(?:/(control|audit|report|questions))?$'));
      if (req.method === 'GET') {
        if (path === '/favicon.ico') return reply(200, assets.get('/branding/friday-mark.svg'), 'svg');
        if (assets.has(path)) return reply(200, assets.get(path), path.split('.').pop());
        if (path === '/api/info') {
          await runtime.provider?.refresh?.();
          const catalog = runtime.provider?.catalog.live ? runtime.provider.catalog : null;
          const live = catalog && {...catalog, models: generationModels(catalog)};
          if (live && !live.models.length && !live.discovery?.error)
            live.discovery = {checkedAt: 0, ...live.discovery, error: noGenerationModels};
          return reply(200, {
            sample,
            taxonomy,
            live,
            attachmentLimits,
            history: catalog ? runtime.observations.history(catalog) : []
          } satisfies DashboardInfo);
        }
        if (path === '/api/runs') return reply(200, runtime.list(url.searchParams.get('all') === '1'));

        if (route && route[2] !== 'control') return await history(route[1], route[2], url, res);
        const file = path.match(new RegExp('^/apps/(' + idPattern + ')/([0-9]+)/([0-9]+)/([a-zA-Z0-9.-]+)$'));
        if (file) {
          const [, id, rev, iteration, name] = file;
          const files =
            name === 'artifact.txt' ? runtime.textFiles(id, +rev, +iteration) : runtime.files(id, +rev, +iteration);
          if (Object.hasOwn(files, name))
            return reply(
              200,
              files[name],
              name.split('.').pop(),
              // Never run generated content with the dashboard's origin.
              /^(?:index\.html|result\.[a-z0-9]+)$/.test(name) &&
                !['result.json', 'result.csv', 'result.txt'].includes(name)
                ? name
                : undefined
            );
        }
      }
      if (req.method === 'DELETE' && route && !route[2]) {
        if (req.headers['x-friday'] !== '1') return reply(403, {error: '管制画面から操作してください'});
        runtime.deleteRun(route[1]);
        return reply(200, {deleted: route[1]});
      }
      if (
        req.method === 'POST' &&
        req.headers['content-type'] === 'application/json' &&
        req.headers['x-friday'] === '1'
      ) {
        const body = await readBody(req, path);
        if (route?.[2] === 'questions')
          return reply(200, await answerWithLanguage(runtime, route[1], questionInput.parse(body)));
        if (path === '/api/runs/delete') {
          const input = deletionInput.safeParse(body);
          if (!input.success) return reply(400, {error: '削除対象を確認してください'});
          runtime.deleteRuns(input.data.ids);
          return reply(200, {deleted: input.data.ids});
        }
        if (path === '/api/models/refresh') {
          await runtime.provider?.refresh?.(true);
          return reply(200, {ok: true});
        }
        if (path === '/api/plan') {
          const input = missionInput.parse(body);
          const result = input.compare
            ? await estimateWithLanguage(runtime, input, () => res.destroyed)
            : runtime.preview(input);
          if (result?.config.finalReview) result.reviewConsent = reviewConsent(result);
          if (result) return reply(200, result);
          return;
        }

        // Lock only launches, including their async model refresh. Pause,
        // cancel and steering must still reach the active fleet.
        const control = route?.[2] === 'control' ? controlInput.parse(body) : undefined;
        const launch = path === '/api/runs' || control?.action === 'resume' || control?.action === 'declineResearch';
        if (launch && (starting || runtime.active.size)) return reply(409, {error: '他の実行が進行中です'});
        if (launch) starting = true;
        try {
          if (path === '/api/runs') {
            const input = missionInput.parse(body);
            if (input.live !== false && runtime.provider?.complete && !runtime.preview(input).local) {
              if (!input.confirm) return reply(400, {error: '有料実行には確認が必要です'});
              await runtime.provider.refresh?.();
              if (input.finalReview && input.reviewConsent !== reviewConsent(runtime.preview(input)))
                return reply(409, {error: '最終査読の担当・費用・実行条件をもう一度確認してください。'});
            }
            return reply(201, {id: runtime.start(input)});
          }
          if (control && route) {
            const {action, message, target, approval} = control;
            if (launch && control.live !== false && !runtime.state(route[1]).plan.local)
              await runtime.provider?.refresh?.();
            runtime.control(route[1], action, message, target, approval);
            return reply(200, {ok: true});
          }
        } finally {
          if (launch) starting = false;
        }
      }
      reply(404, {error: '該当データなし'});
    } catch (error) {
      replyError(res, error);
    }
  });
  return server;
}

if (import.meta.main) {
  const runtime = new Runtime({provider: await loadProvider(), pace: 430});
  importExamples(runtime);
  const server = createDashboard(runtime);
  server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => {
    console.log('Friday  http://127.0.0.1:' + portFor(server));
  });
}
