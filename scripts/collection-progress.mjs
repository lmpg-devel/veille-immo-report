import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const branch = 'refs/heads/veille-immo-progress';
const local = 'refs/veille-immo/progress';
const sources = new Set(['OSM', 'Immoweb', 'Immovlan', '2ememain', 'Zimmo', 'Agences', 'Validation']);

/** Publish bounded numeric telemetry only. A reporting failure must not discard collected listings. */
export function reportProgress(property, source, done, total) {
  const { GITHUB_ACTIONS, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, RUNNER_TEMP } = process.env;
  if (GITHUB_ACTIONS !== 'true' || !/^\d+$/.test(runId || '') || !RUNNER_TEMP) return;
  if (!['maison','terrain'].includes(property) || !sources.has(source) || !Number.isSafeInteger(done)
      || !Number.isSafeInteger(total) || done < 0 || done > total) return;
  const file = join(RUNNER_TEMP, 'veille-progress-' + runId + '-' + attempt + '.json');
  const now = Date.now();
  const stage = property + '/' + source;
  try {
    let last = {};
    try { last = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (last.stage === stage && now - last.time < 30000 && done !== total) return;
    writeFileSync(file, JSON.stringify({stage, time: now}));
    const snapshot = {runId, attempt, property, source, done, total, updatedAt: new Date(now).toISOString()};
    const git = (args, input) => execFileSync('git', args, {input, encoding:'utf8', timeout:12000, stdio:['pipe','pipe','pipe']}).trim();
    const blob = git(['hash-object','-w','--stdin'], JSON.stringify(snapshot));
    const tree = git(['mktree'], '100644 blob ' + blob + '\tprogress.json\n');
    let parent = git(['for-each-ref','--format=%(objectname)',local]);
    if (!parent && git(['ls-remote','--heads','origin',branch])) {
      git(['fetch','--quiet','--depth=1','origin',branch]);
      parent = git(['rev-parse','FETCH_HEAD']);
    }
    const commit = git(['commit-tree',tree,...(parent ? ['-p',parent] : []),'-m','Collection progress']);
    git(['push','--quiet','origin',commit + ':' + branch]);
    git(['update-ref',local,commit]);
  } catch (error) {
    console.warn('Progression temporairement indisponible (' + (error.code || error.status || 'écriture') + ')');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [property, source, done, total] = process.argv.slice(2);
  reportProgress(property, source, Number(done), Number(total));
}
