const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
// Git resolves symlinks in repository paths (including macOS /var).
const temporaryRoot = require('node:fs').realpathSync(os.tmpdir());
const path = require('node:path');
const { test } = require('node:test');
const AdmZip = require('adm-zip');

// Patchwork never rewrites line endings, so the suite pins Git's line-ending
// configuration for every repository it creates, clones, or patches. Without
// this, a host with core.autocrlf=true fails content assertions.
const gitConfigPath = path.join(temporaryRoot, 'patchwork-test-gitconfig');
require('node:fs').writeFileSync(gitConfigPath, '[core]\n\tautocrlf = false\n\teol = lf\n');
process.env.GIT_CONFIG_GLOBAL = gitConfigPath;
process.env.GIT_CONFIG_SYSTEM = gitConfigPath;

const { createBundle, fingerprintRepository, runGit } = require('../src/agent/services/git');
const { GitService, buildCompareRows, parsePorcelainStatus } = require('../src/agent/services/git-service');
const { IacService } = require('../src/agent/services/iac-service');
const { ResultService, parsePlainTextResult } = require('../src/agent/services/result-service');
const { SkillService, skillDocument, skillSlug } = require('../src/agent/services/skill-service');
const { LibraryService, normalizeLibrary } = require('../src/agent/services/library-service');
const {
  DEFAULT_GIT_SUMMARY_PROMPT,
  MAX_PROMPT_FILE_BYTES,
  PromptService,
  parsePromptDocument,
  promptDocument,
  resolveGitSummaryPrompt,
} = require('../src/agent/services/prompt-service');
const {
  buildAgentInstructions,
  buildFollowUpPrompt,
  resolveTreeTaskRepositories,
  TaskService,
} = require('../src/agent/services/task-service');
const {
  WorktreeService,
  mergeResultFilename,
  parseMergeResult,
  parseWorktreeList,
  validateCommitMessage,
} = require('../src/agent/services/worktree-service');

async function createRepository(root) {
  const repositoryPath = path.join(root, 'sample-repository');
  await fs.mkdir(repositoryPath, { recursive: true });
  await runGit(repositoryPath, ['init', '-b', 'main']);
  await runGit(repositoryPath, ['config', 'user.email', 'patchwork@example.invalid']);
  await runGit(repositoryPath, ['config', 'user.name', 'Patchwork Test']);
  // Keep line endings deterministic regardless of the host's core.autocrlf setting.
  await runGit(repositoryPath, ['config', 'core.autocrlf', 'false']);
  await runGit(repositoryPath, ['config', 'core.eol', 'lf']);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'hello\n');
  await runGit(repositoryPath, ['add', 'hello.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Initial commit']);
  return repositoryPath;
}

async function createDivergentHistory(repositoryPath) {
  await runGit(repositoryPath, ['switch', '-c', 'feature/history-only']);
  await fs.writeFile(path.join(repositoryPath, 'feature.txt'), 'feature history\n');
  await runGit(repositoryPath, ['add', 'feature.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Feature-only commit']);
  const { stdout: featureCommitOutput } = await runGit(repositoryPath, ['rev-parse', 'HEAD']);
  const featureCommit = featureCommitOutput.trim();
  await runGit(repositoryPath, ['tag', 'feature-history']);

  await runGit(repositoryPath, ['switch', 'main']);
  await fs.writeFile(path.join(repositoryPath, 'main.txt'), 'main history\n');
  await runGit(repositoryPath, ['add', 'main.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Main-only commit']);
  const { stdout: mainCommitOutput } = await runGit(repositoryPath, ['rev-parse', 'HEAD']);

  return {
    featureCommit,
    mainCommit: mainCommitOutput.trim(),
  };
}

async function ingestDownloadedText(results, tasks, task, text) {
  const incomingDir = path.join(tasks.taskDirectory(task.taskId), 'incoming');
  await fs.mkdir(incomingDir, { recursive: true });
  const downloadedPath = path.join(incomingDir, task.resultFilename);
  await fs.writeFile(downloadedPath, text);
  return results.ingestTextFile(task.taskId, downloadedPath);
}

test('Git Summary prompts use the saved prompt when present and the built-in prompt otherwise', () => {
  assert.equal(resolveGitSummaryPrompt('  Review these changes.  '), 'Review these changes.');
  assert.equal(resolveGitSummaryPrompt('\r\n'), DEFAULT_GIT_SUMMARY_PROMPT);
  assert.match(DEFAULT_GIT_SUMMARY_PROMPT, /Review all \*\*uncommitted Git changes\*\*/);
  assert.ok(DEFAULT_GIT_SUMMARY_PROMPT.includes('<type>(<optional-scope>): <concise summary>'));
  assert.match(DEFAULT_GIT_SUMMARY_PROMPT, /Do not append a verification report or test-status section/i);
});

test('Git Summary prompt service uses the saved prompt as the replaceable Source Control instruction', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-prompts-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const prompts = new PromptService(root);
  assert.equal(await prompts.gitSummaryPrompt(), null);

  await prompts.save({
    name: 'Git Summary',
    description: 'Source Control commit message prompt',
    content: 'Write a concise Conventional Commit message for these changes.',
  });

  assert.equal(
    await prompts.gitSummaryPrompt(),
    'Write a concise Conventional Commit message for these changes.',
  );
  assert.equal(
    resolveGitSummaryPrompt(await prompts.gitSummaryPrompt()),
    'Write a concise Conventional Commit message for these changes.',
  );
});

test('saved prompts are Markdown documents, discover hand-authored files, and migrate legacy JSON', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-prompt-files-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));

  const promptsDirectory = path.join(root, 'prompts');
  await fs.mkdir(promptsDirectory, { recursive: true });
  const handAuthored = [
    '# Architecture review',
    '',
    'Review the design against the repository architecture.',
  ].join('\n');
  await fs.writeFile(path.join(promptsDirectory, 'architecture-review.md'), handAuthored);

  const legacyPrompt = {
    id: 'prompt-legacy',
    name: 'Legacy review',
    description: 'Migrated prompt',
    content: '# Legacy review\n\nPreserve the old prompt during migration.',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  };
  await fs.writeFile(path.join(root, 'prompts.json'), `${JSON.stringify([legacyPrompt])}\n`);

  const service = new PromptService(root);
  const prompts = await service.list();
  assert.equal(prompts.length, 2);
  assert.ok(prompts.some((prompt) => prompt.name === 'Architecture review' && prompt.fileName === 'architecture-review.md'));
  assert.ok(prompts.some((prompt) => prompt.id === legacyPrompt.id && prompt.fileName === 'legacy-review.md'));
  assert.equal(await fs.readFile(path.join(root, 'prompts', 'legacy-review.md'), 'utf8').then((text) => text.includes(legacyPrompt.content)), true);
  await fs.access(path.join(root, 'prompts.json.migrated'));

  const direct = parsePromptDocument(handAuthored, 'architecture-review.md');
  assert.equal(direct.name, 'Architecture review');
  assert.equal(direct.description, 'Review the design against the repository architecture.');
  assert.equal(direct.content, handAuthored);

  const formatted = promptDocument({
    id: 'prompt-test',
    name: 'Test',
    description: 'Description',
    content: 'Instruction text.',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  });
  assert.match(formatted, /id: "prompt-test"/);
  assert.match(formatted, /Instruction text\./);

  const longContent = '# Long\n\n' + 'Instruction. '.repeat(3000);
  assert.ok(Buffer.byteLength(longContent, 'utf8') > 12_000);
  assert.ok(Buffer.byteLength(longContent, 'utf8') < MAX_PROMPT_FILE_BYTES);
  const saved = await service.save({ name: 'Long', content: longContent });
  assert.equal((await service.list()).find((prompt) => prompt.id === saved.id).content, longContent.trim());
});

test('library visibility preferences default to enabled and persist disabled resources', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-library-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));

  const first = new LibraryService(root);
  const items = await first.decorate('prompts', [{ id: 'prompt-1', name: 'One' }, { id: 'prompt-2', name: 'Two' }]);
  assert.deepEqual(items.map((item) => item.enabled), [true, true]);

  await first.setEnabled('prompts', 'prompt-1', false);
  assert.equal((await first.decorate('prompts', [{ id: 'prompt-1' }]))[0].enabled, false);
  assert.match(await fs.readFile(path.join(root, 'library.json'), 'utf8'), /prompt-1/);

  const second = new LibraryService(root);
  assert.equal((await second.decorate('prompts', [{ id: 'prompt-1' }]))[0].enabled, false);
  await second.setEnabled('prompts', 'prompt-1', true);
  assert.equal((await second.decorate('prompts', [{ id: 'prompt-1' }]))[0].enabled, true);

  assert.deepEqual(normalizeLibrary({ prompts: { 'prompt-3': false }, skills: { 'skill-1': { enabled: true } } }), {
    schemaVersion: 1,
    prompts: { 'prompt-3': { enabled: false } },
    skills: { 'skill-1': { enabled: true } },
  });
});

test('skills support managed personal CRUD while preserving stable path ids', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-managed-skills-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const homeDirectory = path.join(root, 'home');
  const service = new SkillService({ homeDirectory });

  assert.equal(skillSlug('Code Review / Accessibility'), 'code-review-accessibility');
  assert.match(skillDocument({ name: 'Code Review', description: 'Review code.', content: 'Do the review.' }), /^---\nname:/);

  const created = await service.create({
    name: 'Code Review',
    description: 'Review code.',
    content: 'Do the review.',
    provider: 'Codex',
    scope: 'user',
  });
  assert.equal(created.scope, 'user');
  assert.equal(created.provider, 'Codex');
  assert.equal(created.writable, true);
  assert.equal(created.content, 'Do the review.');

  const updated = await service.update(created.id, {
    name: 'Code Review',
    description: 'Review code carefully.',
    content: 'Do the review carefully.',
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.description, 'Review code carefully.');
  assert.equal(updated.content, 'Do the review carefully.');

  const skills = await service.discover([]);
  assert.ok(skills.some((skill) => skill.id === created.id));
  await service.remove(created.id, []);
  assert.equal((await service.discover([])).some((skill) => skill.id === created.id), false);
});

test('Git Summary result instructions do not ask for verification in the generated summary', () => {
  const instructions = buildAgentInstructions('summary-task', [], { summaryOnly: true });
  assert.match(instructions, /"summary": "A concise summary of the change\."/);
  assert.doesNotMatch(instructions, /A concise summary of the implementation and verification performed/);
});

test('generated task protocols identify selected prompt files without embedding their bodies', () => {
  const prompts = [{
    id: 'prompt-review',
    name: 'Architecture review',
    description: 'Review architecture.',
    file: 'prompts/architecture-review.md',
  }];
  const instructions = buildAgentInstructions('task-1', [], { prompts });
  assert.match(instructions, /selected saved prompt/i);
  assert.match(instructions, /prompts\//);
  assert.doesNotMatch(instructions, /Review architecture\./);

  const handoff = buildFollowUpPrompt(
    { taskId: 'task-1', answerOnly: false, repositories: [] },
    'Continue the task.',
    'ask',
    [],
    [{ fileName: 'architecture-review.md' }],
  );
  assert.match(handoff, /architecture-review\.md/);
  assert.doesNotMatch(handoff, /Review architecture\./);
});

test('follow-up turns persist Ask/Agent state without rewriting the legacy answerOnly flag', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-follow-up-turns-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const contextRepositoryPath = await createRepository(path.join(root, 'context'));
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Answer a software question, then continue the task as needed.',
    repositories: [
      { path: repositoryPath, access: 'edit' },
      { path: contextRepositoryPath, access: 'context' },
    ],
    answerOnly: true,
    autoApply: true,
  });
  const conversationId = '3f2b7f68-6d1a-4a7e-9d5e-0d3a5f7b1c22';
  const conversationUrl = `https://chatgpt.com/c/${conversationId}`;
  const archive = new AdmZip(task.packagePath);
  const manifest = JSON.parse(archive.getEntry('manifest.json').getData().toString('utf8'));
  const manifestEditable = manifest.repositories.find((repository) => repository.access === 'edit');
  const manifestContext = manifest.repositories.find((repository) => repository.access === 'context');
  assert.equal(manifestEditable.readOnly, true, 'Ask packaging is effectively read-only');
  assert.equal(manifestContext.readOnly, true, 'Context stays effectively read-only in Ask mode');
  const agentPrompt = buildFollowUpPrompt(task, 'Implement the requested change now.', 'agent');
  assert.match(agentPrompt, /manifest `access` is `context` remain read-only/i);
  assert.match(agentPrompt, /only repositories with `access` `edit` may be changed/i);
  assert.match(agentPrompt, /original Ask package intentionally did not contain an Agent result contract/i);
  assert.match(agentPrompt, /PATCHWORK_RESULT_END/);
  assert.match(agentPrompt, /Do not base64-encode the whole JSON object/i);
  assert.match(agentPrompt, /schemaVersion: 2/);

  await tasks.updateTask(task.taskId, { conversationId, conversationUrl, state: 'completed' });

  const ask = await tasks.createFollowUp(task.taskId, {
    mode: 'ask',
    prompt: 'Explain the current implementation.',
    model: 'luna',
    reasoningMode: 'low',
  });
  assert.equal(ask.answerOnly, true);
  assert.equal(ask.activeTurnId, ask.turns[0].id);
  assert.equal(ask.turns[0].mode, 'ask');
  assert.equal(ask.turns[0].state, 'created');
  await tasks.updateFollowUpChatStatus(task.taskId, 'completed', conversationId);

  const afterAsk = await tasks.getTask(task.taskId);
  assert.equal(afterAsk.answerOnly, true);
  assert.equal(afterAsk.activeTurnId, null);
  assert.equal(afterAsk.state, 'completed');
  assert.equal(afterAsk.turns[0].state, 'completed');

  const agent = await tasks.createFollowUp(task.taskId, {
    mode: 'agent',
    prompt: 'Implement the requested change now.',
    model: 'luna',
    reasoningMode: 'high',
  });
  assert.equal(agent.answerOnly, true, 'legacy task identity remains answerOnly-compatible');
  assert.equal(agent.activeTurnId, agent.turns[1].id);
  assert.equal(agent.turns[1].mode, 'agent');
  assert.equal(agent.turns[1].model, 'luna');
  assert.equal(agent.turns[1].reasoningMode, 'high');
  assert.equal(agent.conversationId, conversationId);
  assert.equal(agent.conversationUrl, conversationUrl);
  const editableRepository = agent.repositories.find((repository) => (
    path.resolve(repository.path) === path.resolve(repositoryPath)
  ));
  const contextRepository = agent.repositories.find((repository) => (
    path.resolve(repository.path) === path.resolve(contextRepositoryPath)
  ));
  assert.equal(editableRepository.readOnly, false, 'Agent follow-up restores the configured Edit repository');
  assert.equal(contextRepository.readOnly, true, 'Agent follow-up preserves the configured Context repository');
  assert.equal(agent.resultFilename, `chatgpt-ide-result-${task.taskId}.txt`);

  await assert.rejects(
    tasks.createFollowUp(task.taskId, { mode: 'ask', prompt: 'Concurrent turn should be rejected.' }),
    /another follow-up turn is already active/i,
  );

  const fresh = await tasks.createTask({
    taskText: 'Prepare a task for a concurrent send race.',
    repositories: [{ path: repositoryPath }],
    answerOnly: true,
  });
  await tasks.updateTask(fresh.taskId, {
    state: 'completed',
    conversationId,
    conversationUrl,
  });
  const concurrent = await Promise.allSettled([
    tasks.createFollowUp(fresh.taskId, { mode: 'ask', prompt: 'First turn.' }),
    tasks.createFollowUp(fresh.taskId, { mode: 'ask', prompt: 'Second turn.' }),
  ]);
  assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.filter((result) => result.status === 'rejected').length, 1);
});

test('a stale Agent follow-up result fails only the active turn', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-follow-up-stale-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({ taskText: 'Explain this repository, then continue later.', repositories: [repository], autoApply: false });
  const conversationId = '6a3c8e79-7e2b-4b8f-8e6f-1e4b6a8c2d33';
  const conversationUrl = `https://chatgpt.com/c/${conversationId}`;
  await tasks.updateTask(task.taskId, { state: 'completed', conversationId, conversationUrl });
  const followUp = await tasks.createFollowUp(task.taskId, {
    mode: 'agent',
    prompt: 'Make the requested refinement.',
    model: 'luna',
    reasoningMode: 'medium',
  });
  const submitted = await tasks.markFollowUpSubmitted(task.taskId, followUp.activeTurnId, {
    conversationId,
    conversationUrl,
  });
  const results = new ResultService(tasks);
  const resultText = plainTextResult(submitted, '', 'feat(task): stale follow-up result');

  await assert.rejects(
    results.ingestResult(
      task.taskId,
      'Validating stale follow-up result…',
      (current) => results.readPlainTextResult(current, resultText, null, {
        id: 'stale-result',
        name: submitted.resultFilename,
        createTime: (Date.now() - 60_000) / 1000,
      }),
    ),
    /predates the active Agent follow-up/i,
  );

  const current = await tasks.getTask(task.taskId);
  assert.equal(current.state, 'completed');
  assert.equal(current.activeTurnId, null);
  assert.equal(current.turns.at(-1).state, 'failed');
});

function plainTextResult(task, patch, commitMessage = 'fix(task): apply generated changes') {
  return `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Implemented the requested change.',
    commitMessage,
    repositories: [{
      id: task.repositories[0].id,
      baseCommit: task.repositories[0].baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patch).toString('base64'),
    }],
  })}\nPATCHWORK_RESULT_END`;
}

function plainTextMultiRepositoryResult(task, patches, commitMessage = 'feat(workspace): update repositories') {
  return `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Implemented the requested multi-repository change.',
    commitMessage,
    repositories: task.repositories.map((repository) => ({
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patches.get(repository.id) || '').toString('base64'),
    })),
  })}\nPATCHWORK_RESULT_END`;
}

test('Git Summary tasks package staged and unstaged changes into a visible read-only task', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-git-summary-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const resolvedRepositoryPath = await fs.realpath(repositoryPath);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'staged change\n');
  await runGit(repositoryPath, ['add', 'hello.txt']);
  await fs.writeFile(path.join(repositoryPath, 'unstaged.txt'), 'unstaged change\n');

  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Review uncommitted changes.',
    repositories: [repository],
    autoApply: false,
    summaryOnly: true,
  });

  assert.equal(task.summaryOnly, true);
  assert.equal(task.repositories.length, 1);
  assert.equal(task.repositories[0].path, resolvedRepositoryPath);
  assert.equal(task.repositories[0].readOnly, true);
  assert.equal(task.repositories[0].workingChanges, true);
  assert.match(task.resultFilename, /^chatgpt-ide-result-[0-9a-f-]{36}\.txt$/i);
  assert.match(task.handoffPrompt, /PATCHWORK_RESULT_V1/);
  assert.match(task.handoffPrompt, /Return an empty patch for every repository/i);
  assert.equal((await tasks.listTasks()).length, 1);

  const zip = new AdmZip(task.packagePath);
  const manifest = JSON.parse(zip.getEntry('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.repositories[0].workingChanges, true);
  assert.equal(manifest.repositories[0].snapshot, true);
  assert.equal(manifest.repositories[0].readOnly, true);
  const agentInstructions = zip.getEntry('AGENTS.md').getData().toString('utf8');
  assert.match(agentInstructions, /read-only Git summary task/i);
  assert.match(agentInstructions, /PATCHWORK_RESULT_V1/);
  assert.match(agentInstructions, /Every repository patch in the result must be empty/i);
  assert.ok(zip.getEntry(`repositories/${repository.id}.bundle`));

  const result = await ingestDownloadedText(
    new ResultService(tasks),
    tasks,
    task,
    plainTextResult(task, '', 'fix(source-control): generate AI commit summaries'),
  );
  assert.equal(result.state, 'ready');
  assert.equal(result.result.commitMessage, 'fix(source-control): generate AI commit summaries');
});

test('outbound task packages are ZIP archives containing real Git bundles', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-package-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const history = await createDivergentHistory(repositoryPath);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.',
    repositories: [repository],
    autoApply: false,
  });

  assert.match(task.packagePath, /\.zip$/);
  assert.equal(task.transport, 'zip-git-bundle');
  assert.equal(task.resultTransport, 'downloaded-text-file');
  const zip = new AdmZip(task.packagePath);
  const entries = new Map(zip.getEntries().map((entry) => [entry.entryName, entry]));
  assert.ok(entries.has('AGENTS.md'));
  assert.ok(entries.has('TASK.md'));
  assert.ok(entries.has('manifest.json'));
  assert.ok(entries.has(`repositories/${repository.id}.bundle`));
  const manifest = JSON.parse(entries.get('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.taskId, task.taskId);
  assert.equal(manifest.repositories[0].baseCommit, repository.baseCommit);
  assert.equal(JSON.stringify(manifest).includes(repositoryPath), false);
  const agentInstructions = entries.get('AGENTS.md').getData().toString('utf8');
  assert.match(agentInstructions, /PATCHWORK_RESULT_V1/);
  assert.match(agentInstructions, new RegExp(`chatgpt-ide-result-${task.taskId}\\.txt`));
  assert.match(agentInstructions, /do not print or paste the result envelope/i);
  assert.match(agentInstructions, /detailed Conventional Commit message/i);
  assert.match(agentInstructions, /complete message.*commitMessage/i);
  assert.match(task.handoffPrompt, /Source Control AI Summary\/Suggestion/i);
  const packagedBundle = entries.get(`repositories/${repository.id}.bundle`).getData();
  const sourceBundle = await fs.readFile(path.join(tasks.taskDirectory(task.taskId), 'repositories', `${repository.id}.bundle`));
  assert.deepEqual(packagedBundle, sourceBundle);
  const extractedBundle = path.join(root, 'uploaded-repository.bundle');
  await fs.writeFile(extractedBundle, packagedBundle);
  await runGit(repositoryPath, ['bundle', 'verify', extractedBundle]);
  const { stdout: bundleHeads } = await runGit(root, ['bundle', 'list-heads', extractedBundle]);
  assert.ok(bundleHeads.includes(`${history.featureCommit} refs/heads/feature/history-only`));
  assert.ok(bundleHeads.includes(`${history.featureCommit} refs/tags/feature-history`));
  assert.ok(bundleHeads.includes(`${history.mainCommit} refs/heads/main`));
});

test('standalone exports include only the checkout by default and explicitly selected branch refs', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-export-branches-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const history = await createDivergentHistory(repositoryPath);
  await runGit(repositoryPath, ['branch', 'feature/another', history.featureCommit]);
  await runGit(repositoryPath, ['update-ref', 'refs/remotes/origin/tracked', history.featureCommit]);
  await runGit(repositoryPath, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/tracked']);
  const service = new GitService(root);
  const listed = await service.branches(repositoryPath);
  assert.equal(listed.branches[0].ref, 'refs/heads/main');
  assert.equal(listed.branches[0].current, true);
  assert.deepEqual(listed.branches.filter((branch) => branch.kind === 'remote').map((branch) => branch.ref),
    ['refs/remotes/origin/tracked']);

  const tasks = new TaskService(root);
  await tasks.initialize();
  const readExport = async (input) => {
    const archive = new AdmZip(await tasks.exportBundle({ repositories: [{ path: repositoryPath }], ...input }));
    const manifest = JSON.parse(archive.readAsText('manifest.json'));
    const entry = manifest.repositories[0];
    const bundle = path.join(root, `export-${crypto.randomUUID()}.bundle`);
    await fs.writeFile(bundle, archive.getEntry(entry.bundleFile).getData());
    const { stdout } = await runGit(root, ['bundle', 'list-heads', bundle]);
    return { entry, heads: stdout };
  };

  const onlyCheckout = await readExport({});
  assert.deepEqual(onlyCheckout.entry.includedBranches.map((branch) => branch.ref), ['refs/heads/main']);
  assert.match(onlyCheckout.heads, /refs\/heads\/main/);
  assert.doesNotMatch(onlyCheckout.heads, /feature\/history-only|feature\/another|refs\/remotes\/origin\/tracked/);

  const extra = await readExport({ branchSelections: [{
    path: repositoryPath,
    refs: ['refs/heads/feature/history-only', 'refs/remotes/origin/tracked'],
  }] });
  assert.deepEqual(extra.entry.includedBranches.map((branch) => branch.ref),
    ['refs/heads/main', 'refs/heads/feature/history-only', 'refs/remotes/origin/tracked']);
  assert.match(extra.heads, /refs\/heads\/feature\/history-only/);
  assert.match(extra.heads, /refs\/remotes\/origin\/tracked/);
  assert.doesNotMatch(extra.heads, /refs\/heads\/feature\/another/);
  assert.equal(extra.entry.baseCommit, history.mainCommit);

  await assert.rejects(readExport({ branchSelections: [{ path: repositoryPath,
    refs: ['--all'] }] }), /no longer available/);
  await assert.rejects(readExport({ branchSelections: [{ path: root, refs: [] }] }),
    /unknown or duplicate repository/);
  await assert.rejects(readExport({ branchSelections: [{ path: repositoryPath, refs: [] },
    { path: repositoryPath, refs: [] }] }), /unknown or duplicate repository/);
});

test('standalone exports preserve detached HEAD while offering other named branches', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-export-detached-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  await runGit(repositoryPath, ['switch', '--detach', 'HEAD']);
  await fs.writeFile(path.join(repositoryPath, 'detached.txt'), 'detached content\n');
  await runGit(repositoryPath, ['add', 'detached.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Detached export commit']);
  const detachedCommit = (await runGit(repositoryPath, ['rev-parse', 'HEAD'])).stdout.trim();
  const tasks = new TaskService(root);
  await tasks.initialize();
  const archive = new AdmZip(await tasks.exportBundle({
    repositories: [{ path: repositoryPath }],
    branchSelections: [{ path: repositoryPath, refs: ['refs/heads/main'] }],
  }));
  const repository = JSON.parse(archive.readAsText('manifest.json')).repositories[0];
  assert.equal(repository.baseCommit, detachedCommit);
  assert.deepEqual(repository.includedBranches.map((branch) => branch.ref), ['refs/heads/main']);
  const bundle = path.join(root, 'detached-export.bundle');
  await fs.writeFile(bundle, archive.getEntry(repository.bundleFile).getData());
  const { stdout: heads } = await runGit(root, ['bundle', 'list-heads', bundle]);
  assert.match(heads, /refs\/heads\/main/);
  assert.ok(heads.includes(`${detachedCommit} HEAD`));
});

test('standalone export branch selection preserves dirty checkout snapshots', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-export-branch-snapshot-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const history = await createDivergentHistory(repositoryPath);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'pending change\n');
  const before = (await runGit(repositoryPath, ['status', '--porcelain=v1'])).stdout;
  const tasks = new TaskService(root);
  await tasks.initialize();
  const archive = new AdmZip(await tasks.exportBundle({
    repositories: [{ path: repositoryPath }],
    branchSelections: [{ path: repositoryPath, refs: ['refs/heads/feature/history-only'] }],
  }));
  const repository = JSON.parse(archive.readAsText('manifest.json')).repositories[0];
  assert.equal(repository.snapshot, true);
  assert.equal(repository.sourceHead, history.mainCommit);
  const bundle = path.join(root, 'snapshot-export.bundle');
  await fs.writeFile(bundle, archive.getEntry(repository.bundleFile).getData());
  const { stdout: heads } = await runGit(root, ['bundle', 'list-heads', bundle]);
  assert.match(heads, /refs\/heads\/feature\/history-only/);
  assert.match(heads, /refs\/patchwork\/task-bundles/);
  const clone = path.join(root, 'clone');
  await runGit(root, ['clone', '--no-checkout', bundle, clone]);
  await runGit(clone, ['checkout', repository.baseCommit]);
  assert.equal(await fs.readFile(path.join(clone, 'hello.txt'), 'utf8'), 'pending change\n');
  assert.equal((await runGit(repositoryPath, ['status', '--porcelain=v1'])).stdout, before);
});

test('bundle creation keeps a detached HEAD commit alongside repository refs', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-detached-bundle-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  await runGit(repositoryPath, ['switch', '--detach', 'HEAD']);
  await fs.writeFile(path.join(repositoryPath, 'detached.txt'), 'detached history\n');
  await runGit(repositoryPath, ['add', 'detached.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Detached-only commit']);
  const { stdout: detachedCommitOutput } = await runGit(repositoryPath, ['rev-parse', 'HEAD']);
  const detachedCommit = detachedCommitOutput.trim();

  const bundlePath = path.join(root, 'detached.bundle');
  await createBundle({ path: repositoryPath }, bundlePath);

  const { stdout: bundleHeads } = await runGit(root, ['bundle', 'list-heads', bundlePath]);
  assert.ok(bundleHeads.includes(`${detachedCommit} HEAD`));
  const clonePath = path.join(root, 'detached-clone');
  await runGit(root, ['clone', '--no-checkout', bundlePath, clonePath]);
  await runGit(clonePath, ['cat-file', '-e', `${detachedCommit}^{commit}`]);
});

test('answer-only tasks package repositories as read-only context without a result-file protocol', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-answer-only-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const task = await tasks.createTask({
    taskText: 'Explain why this parser uses two passes.',
    repositories: [{ path: repositoryPath }],
    answerOnly: true,
  });

  assert.equal(task.answerOnly, true);
  assert.equal(task.repositories[0].readOnly, true);
  assert.equal(task.resultFilename, null);
  assert.equal(task.resultTransport, null);
  assert.match(task.handoffPrompt, /answer the request in detail directly in the chat/i);
  assert.doesNotMatch(task.handoffPrompt, /required downloadable text file/i);

  const archive = new AdmZip(task.packagePath);
  const manifest = JSON.parse(archive.getEntry('manifest.json').getData().toString('utf8'));
  const agentInstructions = archive.getEntry('AGENTS.md').getData().toString('utf8');
  assert.equal(manifest.answerOnly, true);
  assert.equal(manifest.repositories[0].readOnly, true);
  assert.match(agentInstructions, /normal chat response is the complete result/i);
  assert.match(agentInstructions, /do not edit files/i);
  assert.doesNotMatch(agentInstructions, /Produce the plain-text result/);
});

test('tasks can package multiple repositories into one ZIP', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-multi-repository-task-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstRepositoryPath = await createRepository(root);
  const secondRepositoryPath = path.join(root, 'second-repository');
  await fs.mkdir(secondRepositoryPath, { recursive: true });
  await runGit(secondRepositoryPath, ['init', '-b', 'main']);
  await runGit(secondRepositoryPath, ['config', 'user.email', 'patchwork@example.invalid']);
  await runGit(secondRepositoryPath, ['config', 'user.name', 'Patchwork Test']);
  await fs.writeFile(path.join(secondRepositoryPath, 'other.txt'), 'other repository\n');
  await runGit(secondRepositoryPath, ['add', 'other.txt']);
  await runGit(secondRepositoryPath, ['commit', '-m', 'Initial commit']);
  await fs.writeFile(path.join(secondRepositoryPath, 'other.txt'), 'updated other repository\n');
  await fs.writeFile(path.join(secondRepositoryPath, 'untracked.txt'), 'untracked context\n');

  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repositories = await tasks.inspectRepositories([firstRepositoryPath, secondRepositoryPath]);
  assert.equal(repositories.length, 2);

  const task = await tasks.createTask({
    taskText: 'Coordinate the change across both repositories.',
    repositories,
  });

  assert.equal(task.repositories.length, 2);
  const archive = new AdmZip(task.packagePath);
  const manifest = JSON.parse(archive.getEntry('manifest.json').getData().toString('utf8'));
  assert.deepEqual(
    manifest.repositories.map((repository) => repository.bundleFile),
    repositories.map((repository) => `repositories/${repository.id}.bundle`),
  );
  for (const repository of repositories) {
    const entry = archive.getEntry(`repositories/${repository.id}.bundle`);
    assert.ok(entry);
    const stored = await fs.readFile(path.join(tasks.taskDirectory(task.taskId), 'repositories', `${repository.id}.bundle`));
    assert.deepEqual(entry.getData(), stored);
  }

  for (const repository of manifest.repositories) {
    const clonePath = path.join(root, `clone-${repository.id}`);
    await runGit(root, [
      'clone', '--no-checkout',
      path.join(tasks.taskDirectory(task.taskId), repository.bundleFile),
      clonePath,
    ]);
    await runGit(clonePath, ['checkout', '-b', `patchwork/${task.taskId}`, repository.baseCommit]);
    const { stdout: clonedHead } = await runGit(clonePath, ['rev-parse', 'HEAD']);
    assert.equal(clonedHead.trim(), repository.baseCommit);
  }
  assert.equal(await fs.readFile(path.join(root, `clone-${repositories[1].id}`, 'other.txt'), 'utf8'), 'updated other repository\n');
  assert.equal(await fs.readFile(path.join(root, `clone-${repositories[1].id}`, 'untracked.txt'), 'utf8'), 'untracked context\n');
});

test('tasks can include configured IaC repositories as read-only bundle context', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-iac-context-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const iacRepositoryPath = await createRepository(path.join(root, 'iac-root'));
  const settingsPath = path.join(root, 'settings.json');
  await fs.writeFile(settingsPath, `${JSON.stringify({ iac_urls: [iacRepositoryPath] }, null, 2)}\n`);

  const tasks = new TaskService(
    path.join(root, 'data'),
    undefined,
    new IacService({ settingsPath }),
  );
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Use the infrastructure repository as read-only deployment context.',
    repositories: [repository],
    includeIac: true,
  });

  assert.equal(task.includeIac, true);
  assert.equal(task.includes_iac_repos, true);
  assert.equal(task.iac_repos.length, 1);
  assert.equal(task.repositories.length, 1);
  assert.equal(task.iac_repos[0].readOnly, true);
  assert.equal(task.iac_repos[0].status, 'bundled');
  assert.equal(task.iac_repos[0].source, 'local_path');
  assert.equal(task.iac_repos[0].source_path, iacRepositoryPath);
  assert.match(task.iac_repos[0].bundle, /^iac\/sample-repository(?:-2)?\.bundle$/);

  const archive = new AdmZip(task.packagePath);
  const manifest = JSON.parse(archive.getEntry('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.iac_settings_path, settingsPath);
  assert.equal(manifest.iac_repos[0].bundle, task.iac_repos[0].bundle);
  assert.ok(archive.getEntry(task.iac_repos[0].bundle));

  const clonePath = path.join(root, 'iac-clone');
  await runGit(root, ['clone', '--no-checkout', path.join(tasks.taskDirectory(task.taskId), task.iac_repos[0].bundle), clonePath]);
  await runGit(clonePath, ['checkout', '-b', `patchwork/${task.taskId}`, task.iac_repos[0].baseCommit]);
  const { stdout: clonedHead } = await runGit(clonePath, ['rev-parse', 'HEAD']);
  assert.equal(clonedHead.trim(), task.iac_repos[0].baseCommit);
  assert.equal(await fs.readFile(path.join(clonePath, 'hello.txt'), 'utf8'), 'hello\n');
});

test('IaC bundles preserve local working changes without making the IaC repository patchable', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-iac-dirty-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const iacRepositoryPath = await createRepository(path.join(root, 'iac-root'));
  await fs.writeFile(path.join(iacRepositoryPath, 'hello.txt'), 'iac working change\n');
  await fs.writeFile(path.join(iacRepositoryPath, 'untracked.tf'), 'resource "demo" {}\n');
  const settingsPath = path.join(root, 'settings.json');
  await fs.writeFile(settingsPath, `${JSON.stringify({ iac_urls: [iacRepositoryPath] }, null, 2)}\n`);

  const tasks = new TaskService(
    path.join(root, 'data'),
    undefined,
    new IacService({ settingsPath }),
  );
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Reference the current infrastructure working tree.',
    repositories: [repository],
    includeIac: true,
  });

  const iac = task.iac_repos[0];
  assert.equal(iac.workingChanges, true);
  assert.equal(iac.snapshot, true);
  assert.match(iac.workingStatus, /hello\.txt|untracked\.tf/);

  const clonePath = path.join(root, 'iac-dirty-clone');
  await runGit(root, ['clone', '--no-checkout', path.join(tasks.taskDirectory(task.taskId), iac.bundle), clonePath]);
  await runGit(clonePath, ['checkout', '-b', `patchwork/${task.taskId}`, iac.baseCommit]);
  assert.equal(await fs.readFile(path.join(clonePath, 'hello.txt'), 'utf8'), 'iac working change\n');
  assert.equal(await fs.readFile(path.join(clonePath, 'untracked.tf'), 'utf8'), 'resource "demo" {}\n');
});

test('IaC configuration stays opt-in and malformed settings are rejected', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-iac-settings-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const settingsPath = path.join(root, 'settings.json');
  const service = new IacService({ settingsPath });

  assert.deepEqual(await service.getConfig(), {
    settingsPath,
    exists: false,
    valid: true,
    selectors: [],
    error: null,
  });

  await fs.writeFile(settingsPath, JSON.stringify({ gitops_urls: ['~/ignored'] }));
  const ignored = await service.getConfig();
  assert.deepEqual(ignored.selectors, []);

  await fs.writeFile(settingsPath, JSON.stringify({ iac_urls: ['path-a'] }));
  const configured = await service.getConfig();
  assert.deepEqual(configured.selectors, ['path-a']);

  await fs.writeFile(settingsPath, JSON.stringify({ iac_urls: 'not-a-list' }));
  await assert.rejects(service.resolveRepositories(path.join(root, 'clones')), /settings\.iac_urls must be a list of strings/);
});

test('task attachments are copied into task storage and included in the submitted ZIP', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-attachments-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const attachmentPath = path.join(root, 'requirements.txt');
  await fs.writeFile(attachmentPath, 'reference context\n');
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Use the attached requirements while changing the greeting.',
    repositories: [repository],
    attachments: [{ name: 'requirements.txt', path: attachmentPath }],
  });

  assert.equal(task.attachments.length, 1);
  assert.equal(task.attachments[0].name, 'requirements.txt');
  assert.notEqual(task.attachments[0].path, attachmentPath);
  assert.equal(await fs.readFile(task.attachments[0].path, 'utf8'), 'reference context\n');
  const zip = new AdmZip(task.packagePath);
  const attachmentEntry = zip.getEntry('attachments/requirements.txt');
  assert.ok(attachmentEntry);
  assert.equal(attachmentEntry.getData().toString('utf8'), 'reference context\n');
  const manifest = JSON.parse(zip.getEntry('manifest.json').getData().toString('utf8'));
  assert.deepEqual(manifest.attachments, [{
    name: 'requirements.txt',
    size: Buffer.byteLength('reference context\n'),
    file: 'attachments/requirements.txt',
  }]);
  assert.match(task.handoffPrompt, /requirements\.txt/);
  assert.match(task.handoffPrompt, /task ZIP contains/i);
});

test('task model and reasoning selections are persisted with the task', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-model-selection-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Use Luna with deeper reasoning.',
    repositories: [repository],
    model: 'luna',
    reasoningMode: 'extra-high',
  });

  assert.equal(task.model, 'luna');
  assert.equal(task.reasoningMode, 'extra-high');
  const stored = await tasks.getTask(task.taskId);
  assert.equal(stored.model, 'luna');
  assert.equal(stored.reasoningMode, 'extra-high');

  const lowTask = await tasks.createTask({
    taskText: 'Use Luna with low reasoning.',
    repositories: [repository],
    model: 'luna',
    reasoningMode: 'low',
  });
  assert.equal(lowTask.reasoningMode, 'low');
  const storedLowTask = await tasks.getTask(lowTask.taskId);
  assert.equal(storedLowTask.reasoningMode, 'low');

  const proTask = await tasks.createTask({
    taskText: 'Use Sol Pro.',
    repositories: [repository],
    model: 'sol',
    reasoningMode: 'pro',
  });
  assert.equal(proTask.reasoningMode, 'pro');
  for (const model of ['gpt-6-sol', 'gpt-6-luna']) {
    for (const reasoningMode of ['default', 'low', 'medium', 'high', 'extra-high']) {
      const gpt6Task = await tasks.createTask({
        taskText: `Use ${model} with ${reasoningMode} reasoning.`,
        repositories: [repository],
        model,
        reasoningMode,
      });
      assert.equal(gpt6Task.model, model);
      assert.equal(gpt6Task.reasoningMode, reasoningMode);
      const storedGpt6Task = await tasks.getTask(gpt6Task.taskId);
      assert.equal(storedGpt6Task.model, model);
      assert.equal(storedGpt6Task.reasoningMode, reasoningMode);
    }
  }
  for (const reasoningMode of ['standard', 'extended']) {
    const astraTask = await tasks.createTask({
      taskText: `Use Astra with ${reasoningMode} thinking.`,
      repositories: [repository],
      model: 'astra',
      reasoningMode,
    });
    assert.equal(astraTask.model, 'astra');
    assert.equal(astraTask.reasoningMode, reasoningMode);
    const storedAstraTask = await tasks.getTask(astraTask.taskId);
    assert.equal(storedAstraTask.model, 'astra');
    assert.equal(storedAstraTask.reasoningMode, reasoningMode);
  }
  await assert.rejects(
    tasks.createTask({
      taskText: 'Astra cannot use Instant.',
      repositories: [repository],
      model: 'astra',
      reasoningMode: 'instant',
    }),
    /Unsupported ChatGPT reasoning mode for astra: instant/,
  );
  await assert.rejects(
    tasks.createTask({
      taskText: 'Luna cannot use Pro.',
      repositories: [repository],
      model: 'luna',
      reasoningMode: 'pro',
    }),
    /Unsupported ChatGPT reasoning mode for luna: pro/,
  );
});

test('task mutations serialize updates and reject terminal lifecycle regressions', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-task-state-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Exercise task state ownership.',
    repositories: [{ path: repositoryPath }],
    answerOnly: true,
  });

  await Promise.all([
    tasks.updateTask(task.taskId, { conversationTitle: 'Durable title' }),
    tasks.updateTask(task.taskId, { conversationId: 'conversation-1' }),
  ]);
  let current = await tasks.getTask(task.taskId);
  assert.equal(current.conversationTitle, 'Durable title');
  assert.equal(current.conversationId, 'conversation-1');
  assert.equal(current.revision, 2);

  current = await tasks.markSubmitted(task.taskId, {
    conversationUrl: 'https://chatgpt.com/c/3f2b7f68-6d1a-4a7e-9d5e-0d3a5f7b1c22',
  });
  current = await tasks.updateChatStatus(task.taskId, 'completed', 'COMPLETED');
  assert.equal(current.state, 'completed');
  const unchanged = await tasks.updateChatStatus(task.taskId, 'failed', 'FAILURE');
  assert.equal(unchanged.state, 'completed', 'late terminal callbacks cannot reverse the first terminal outcome');
  await tasks.updateTask(task.taskId, { state: 'ready' });
  await tasks.updateTask(task.taskId, { state: 'applied' });
  await assert.rejects(
    tasks.markSubmitted(task.taskId, { conversationUrl: 'https://chatgpt.com/c/3f2b7f68-6d1a-4a7e-9d5e-0d3a5f7b1c22' }),
    /cannot mark it submitted while the task is applied/i,
  );
  await assert.rejects(tasks.markFailed(task.taskId, 'late failure'), /cannot mark it failed while the task is applied/i);
  await assert.rejects(
    tasks.updateTask(task.taskId, { state: 'failed' }),
    /invalid task state transition: applied -> failed/i,
  );
});

test('result application and rollback share one task mutation owner', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-result-state-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Exercise result mutation ownership.',
    repositories: [{ path: repositoryPath }],
    autoApply: false,
  });
  await tasks.updateTask(task.taskId, { state: 'ready', result: { patches: [] } });
  const results = new ResultService(tasks);
  let releaseApply;
  const applying = new Promise((resolve) => { releaseApply = resolve; });
  let enteredApply;
  const entered = new Promise((resolve) => { enteredApply = resolve; });
  results._applyTask = async () => {
    enteredApply();
    await applying;
    return tasks.updateTask(task.taskId, { state: 'applied' });
  };

  const first = results.apply(task.taskId);
  await entered;
  await assert.rejects(results.apply(task.taskId), /already being changed/i);
  await assert.rejects(results.rollback(task.taskId), /already being changed/i);
  releaseApply();
  assert.equal((await first).state, 'applied');
});

test('submitted tasks can change their apply target without rebuilding the task package', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-task-target-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);

  const firstTree = await trees.create(repositoryPath, 'First target');
  const secondTree = await trees.create(repositoryPath, 'Second target');
  const task = await tasks.createTask({
    taskText: 'Change the greeting.',
    repositories: [{ path: firstTree.path }],
    tree: firstTree,
    autoApply: false,
  });
  await tasks.updateTask(task.taskId, { state: 'submitted' });

  const changed = await tasks.setTarget(task.taskId, {
    repositoryPath: secondTree.path,
    tree: secondTree,
  });
  assert.equal(changed.state, 'submitted');
  assert.equal(changed.treeId, secondTree.id);
  assert.equal(changed.treeName, secondTree.name);
  assert.equal(changed.repositories[0].path, secondTree.path);
  assert.equal(changed.repositories[0].baseCommit, task.repositories[0].baseCommit);
  assert.equal(changed.packagePath, task.packagePath);
  assert.equal(changed.sourceRepositoryPath, await fs.realpath(repositoryPath));

  const restored = await tasks.setTarget(task.taskId, {
    repositoryPath,
    tree: null,
  });
  assert.equal(restored.treeId, null);
  assert.equal(restored.treeName, null);
  assert.equal(restored.repositories[0].path, await fs.realpath(repositoryPath));
});

test('selected local skills are discovered, copied into the task package, and described in the prompt', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-skills-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const homeDirectory = path.join(root, 'home');
  const userSkillPath = path.join(homeDirectory, '.codex', 'skills', 'review-changes');
  const projectSkillPath = path.join(repositoryPath, '.github', 'skills', 'ui-review');
  await fs.mkdir(userSkillPath, { recursive: true });
  await fs.mkdir(projectSkillPath, { recursive: true });
  await fs.writeFile(path.join(userSkillPath, 'SKILL.md'), [
    '---',
    'name: review-changes',
    'description: Review changed code for correctness and maintainability.',
    '---',
    '',
    '# Review changes',
    '',
    'Use this skill when the task asks for a focused code review.',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(projectSkillPath, 'SKILL.md'), [
    '---',
    'name: ui-review',
    'description: Review user interface changes for consistency and accessibility.',
    '---',
    '',
    '# UI review',
    '',
    'Inspect the affected interface and related state before making changes.',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(projectSkillPath, 'checklist.md'), 'Check keyboard focus and labels.\n');

  const skillService = new SkillService({ homeDirectory });
  const tasks = new TaskService(path.join(root, 'data'), skillService);
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const discovered = await skillService.discover([repositoryPath]);

  assert.ok(discovered.some((skill) => skill.name === 'review-changes' && skill.provider === 'Codex' && skill.scope === 'user'));
  assert.ok(discovered.some((skill) => skill.name === 'ui-review' && skill.provider === 'GitHub Copilot' && skill.scope === 'project'));
  const selectedIds = discovered
    .filter((skill) => skill.name === 'review-changes' || skill.name === 'ui-review')
    .map((skill) => skill.id);

  const task = await tasks.createTask({
    taskText: 'Improve the UI and review the resulting changes.',
    repositories: [repository],
    skillIds: selectedIds,
    skillRepositoryPaths: [repositoryPath],
  });

  assert.equal(task.skills.length, 2);
  assert.ok(task.skills.every((skill) => skill.path.startsWith(path.join(path.dirname(task.packagePath), 'skills'))));
  assert.match(task.handoffPrompt, /selected local skills/i);
  assert.match(task.handoffPrompt, /only when it is relevant/i);

  const archive = new AdmZip(task.packagePath);
  const entries = new Map(archive.getEntries().map((entry) => [entry.entryName, entry]));
  const manifest = JSON.parse(entries.get('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.skills.length, 2);
  assert.equal(manifest.skills.every((skill) => !skill.path), true);
  assert.match(entries.get('AGENTS.md').getData().toString('utf8'), /Do not load or invoke unrelated skills/i);

  const uiSkill = task.skills.find((skill) => skill.name === 'ui-review');
  assert.ok(entries.has(`${uiSkill.directory}/SKILL.md`));
  assert.ok(entries.has(`${uiSkill.directory}/checklist.md`));
  assert.equal(entries.get(`${uiSkill.directory}/checklist.md`).getData().toString('utf8'), 'Check keyboard focus and labels.\n');
});

test('dirty repositories keep their full history and capture unstaged files as a task tip', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-working-snapshot-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const history = await createDivergentHistory(repositoryPath);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'locally changed\n');
  await fs.writeFile(path.join(repositoryPath, 'untracked.txt'), 'local context\n');
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const task = await tasks.createTask({
    taskText: 'Continue from the supplied local changes.',
    repositories: [{ path: repositoryPath }],
    autoApply: false,
  });
  const taskRepository = task.repositories[0];
  assert.equal(taskRepository.isSnapshot, true);
  assert.equal(taskRepository.workingChanges, true);
  assert.notEqual(taskRepository.baseCommit, taskRepository.sourceHead);
  assert.equal((await runGit(repositoryPath, ['rev-parse', `${taskRepository.baseCommit}^`])).stdout.trim(), taskRepository.sourceHead);

  const zip = new AdmZip(task.packagePath);
  const bundleEntry = zip.getEntry(`repositories/${taskRepository.id}.bundle`);
  assert.equal(bundleEntry.header.method, 0);
  const manifest = JSON.parse(zip.getEntry('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.repositories[0].workingChanges, true);
  assert.match(manifest.repositories[0].workingStatus, /hello\.txt/);
  assert.match(zip.getEntry('AGENTS.md').getData().toString('utf8'), /view those captured files as unstaged changes/i);

  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${taskRepository.id}.bundle`);
  const { stdout: bundleHeads } = await runGit(root, ['bundle', 'list-heads', bundlePath]);
  assert.ok(bundleHeads.includes(`${history.featureCommit} refs/heads/feature/history-only`));
  assert.ok(bundleHeads.includes(`${history.featureCommit} refs/tags/feature-history`));
  assert.ok(bundleHeads.includes(`${history.mainCommit} refs/heads/main`));
  const clonePath = path.join(root, 'history-clone');
  await runGit(root, ['clone', bundlePath, clonePath]);
  await runGit(clonePath, ['checkout', '--detach', taskRepository.baseCommit]);
  assert.equal((await runGit(clonePath, ['rev-list', '--count', taskRepository.baseCommit])).stdout.trim(), '3');
  assert.equal(await fs.readFile(path.join(clonePath, 'hello.txt'), 'utf8'), 'locally changed\n');
  assert.equal(await fs.readFile(path.join(clonePath, 'untracked.txt'), 'utf8'), 'local context\n');
  const { stdout: suppliedDiff } = await runGit(clonePath, [
    'diff', taskRepository.sourceHead, taskRepository.baseCommit, '--', '.',
  ]);
  assert.match(suppliedDiff, /locally changed/);
  assert.match(suppliedDiff, /untracked\.txt/);
});


test('workspace submodules are discovered from Git metadata and resolved as ordinary task repositories', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-submodule-workspace-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const parentPath = await createRepository(path.join(root, 'parent'));
  const childSourcePath = await createRepository(path.join(root, 'child-source'));
  await runGit(parentPath, [
    '-c', 'protocol.file.allow=always',
    'submodule', 'add', childSourcePath, 'vendor/child',
  ]);
  await runGit(parentPath, ['commit', '-am', 'Add child submodule']);

  const childPath = path.join(parentPath, 'vendor', 'child');
  const { stdout: childHeadOutput } = await runGit(childPath, ['rev-parse', 'HEAD']);
  const childHead = childHeadOutput.trim();
  const git = new GitService(path.join(root, 'git-data'));

  const discovery = await git.submodules(parentPath);
  assert.equal(discovery.submodules.length, 1);
  assert.equal(discovery.submodules[0].path, 'vendor/child');
  assert.equal(discovery.submodules[0].recordedCommit, childHead);
  assert.equal(discovery.submodules[0].available, true);
  assert.equal(discovery.submodules[0].initialized, true);

  const allAsContext = await git.resolveTaskRepositories([{ path: parentPath }], {
    mode: 'all',
    selections: {},
  });
  assert.equal(allAsContext.length, 2);
  const contextChild = allAsContext.find((repository) => repository.origin === 'submodule');
  assert.ok(contextChild);
  assert.equal(contextChild.readOnly, true);
  assert.equal(contextChild.relations[0].submodulePath, 'vendor/child');

  const selectionKey = discovery.submodules[0].selectionKey;
  const selectedEditable = await git.resolveTaskRepositories([
    { path: parentPath, access: 'edit' },
    { path: childPath, access: 'context' },
  ], {
    mode: 'select',
    selections: {
      [selectionKey]: { included: true, access: 'edit' },
    },
  });
  assert.equal(selectedEditable.length, 2, 'manual and submodule selections are deduplicated by real path');
  const editableChild = selectedEditable.find((repository) => (
    path.resolve(repository.path) === path.resolve(childPath)
  ));
  assert.equal(editableChild.readOnly, false, 'Edit wins when the same repository is also Context');
  assert.equal(editableChild.origin, 'manual');

  const tasks = new TaskService(path.join(root, 'task-data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Update the parent and its child repository.',
    repositories: selectedEditable,
  });
  const archive = new AdmZip(task.packagePath);
  const manifest = JSON.parse(archive.getEntry('manifest.json').getData().toString('utf8'));
  const taskChild = task.repositories.find((repository) => (
    path.resolve(repository.path) === path.resolve(childPath)
  ));
  const manifestParent = manifest.repositories.find((repository) => repository.origin === 'manual'
    && repository.name === path.basename(parentPath));
  const manifestChild = manifest.repositories.find((repository) => repository.id === taskChild.id);
  assert.ok(manifestParent);
  assert.ok(manifestChild);
  assert.equal(manifestChild.readOnly, false);
  assert.equal(manifestChild.relations[0].type, 'submodule');
  assert.equal(manifestChild.relations[0].parentRepositoryId, manifestParent.id);
  assert.equal(manifestChild.relations[0].path, 'vendor/child');
  assert.equal(manifestChild.relations[0].recordedCommit, childHead);
  assert.equal(Object.hasOwn(manifestChild.relations[0], 'parentPath'), false);
});

test('coding tree repository resolution rejects more than one editable repository', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-multi-tree-guard-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstPath = await createRepository(path.join(root, 'first'));
  const secondPath = await createRepository(path.join(root, 'second'));

  await assert.rejects(
    () => resolveTreeTaskRepositories(
      { path: firstPath, repositoryPath: firstPath },
      [{ path: firstPath }, { path: secondPath }],
    ),
    /coding trees currently support one editable repository/i,
  );
});

test('dirty targets accept independent results without staging or discarding local work', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-dirty-compatible-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [{ path: repositoryPath }], autoApply: true,
  });
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'returned greeting\n');
  const { stdout: patch } = await runGit(repositoryPath, ['diff', '--binary', '--', 'hello.txt']);
  await runGit(repositoryPath, ['restore', 'hello.txt']);

  await fs.writeFile(path.join(repositoryPath, 'staged.txt'), 'keep staged\n');
  await runGit(repositoryPath, ['add', 'staged.txt']);
  await fs.writeFile(path.join(repositoryPath, 'untracked.txt'), 'keep untracked\n');

  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patch));
  assert.equal(result.state, 'applied');
  assert.deepEqual(result.result.conflicts || [], []);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'returned greeting\n');
  assert.equal((await runGit(repositoryPath, ['diff', '--cached', '--name-only'])).stdout.trim(), 'staged.txt');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'untracked.txt'), 'utf8'), 'keep untracked\n');

  const rolledBack = await new ResultService(tasks).rollback(task.taskId);
  assert.equal(rolledBack.state, 'rolled-back');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'hello\n');
  assert.equal((await runGit(repositoryPath, ['diff', '--cached', '--name-only'])).stdout.trim(), 'staged.txt');
});

test('a dirty file merges independent hunks and rollback preserves the existing edit', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-dirty-three-way-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const original = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), original);
  await runGit(repositoryPath, ['add', 'hello.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Add independent greeting lines']);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Change the first line.', repositories: [{ path: repositoryPath }], autoApply: true,
  });
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), original.replace('line 1\n', 'returned line\n'));
  const { stdout: patch } = await runGit(repositoryPath, ['diff', '-U15', '--binary', '--', 'hello.txt']);
  const local = original.replace('line 14\n', 'local line\n');
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), local);

  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patch));
  assert.equal(result.state, 'applied');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'),
    local.replace('line 1\n', 'returned line\n'));
  assert.match(result.result.appliedRepositories[0].appliedPatchPath, /merged/);

  await new ResultService(tasks).rollback(task.taskId);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), local);
});

test('a result already present in a changed tree is accepted without reapplying or rolling it back', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-already-applied-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [{ path: repositoryPath }], autoApply: true,
  });
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'already returned\n');
  const { stdout: patch } = await runGit(repositoryPath, ['diff', '--binary', '--', 'hello.txt']);
  await fs.writeFile(path.join(repositoryPath, 'another-task.txt'), 'other work\n');
  await runGit(repositoryPath, ['add', 'another-task.txt']);

  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patch));
  assert.equal(result.state, 'applied');
  assert.equal(result.result.appliedRepositories[0].alreadyApplied, true);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'already returned\n');

  await new ResultService(tasks).rollback(task.taskId);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'already returned\n');
  assert.equal((await runGit(repositoryPath, ['diff', '--cached', '--name-only'])).stdout.trim(), 'another-task.txt');
});

test('dirty coding trees commit only returned files, not unrelated staged changes', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-dirty-tree-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const tasks = new TaskService(dataRoot);
  const trees = new WorktreeService(dataRoot);
  await Promise.all([tasks.initialize(), trees.initialize()]);
  const tree = await trees.create(repositoryPath, 'Dirty tree');
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [{ path: tree.path }], tree, autoApply: true,
  });
  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'generated greeting\n');
  const { stdout: patch } = await runGit(tree.path, ['diff', '--binary', '--', 'hello.txt']);
  await runGit(tree.path, ['restore', 'hello.txt']);
  await fs.writeFile(path.join(tree.path, 'unrelated.txt'), 'other staged work\n');
  await runGit(tree.path, ['add', 'unrelated.txt']);

  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task,
    plainTextResult(task, patch, 'fix(greeting): commit only returned files'));
  assert.equal(result.state, 'applied');
  assert.deepEqual(result.result.commitDeferredRepositories, []);
  assert.equal((await runGit(tree.path, ['log', '-1', '--pretty=%s'])).stdout.trim(),
    'fix(greeting): commit only returned files');
  assert.equal((await runGit(tree.path, ['show', '--pretty=format:', '--name-only', 'HEAD'])).stdout.trim(), 'hello.txt');
  assert.equal((await runGit(tree.path, ['diff', '--cached', '--name-only'])).stdout.trim(), 'unrelated.txt');
});

test('coding trees defer commits rather than including local edits from the same file', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-overlap-tree-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const original = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), original);
  await runGit(repositoryPath, ['add', 'hello.txt']);
  await runGit(repositoryPath, ['commit', '-m', 'Add lines']);
  const dataRoot = path.join(root, 'data');
  const tasks = new TaskService(dataRoot);
  const trees = new WorktreeService(dataRoot);
  await Promise.all([tasks.initialize(), trees.initialize()]);
  const tree = await trees.create(repositoryPath, 'Dirty overlap');
  const task = await tasks.createTask({
    taskText: 'Change the first line.', repositories: [{ path: tree.path }], tree, autoApply: true,
  });
  await fs.writeFile(path.join(tree.path, 'hello.txt'), original.replace('line 1\n', 'returned line\n'));
  const { stdout: patch } = await runGit(tree.path, ['diff', '-U15', '--binary', '--', 'hello.txt']);
  const local = original.replace('line 14\n', 'local line\n');
  await fs.writeFile(path.join(tree.path, 'hello.txt'), local);

  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patch));
  assert.equal(result.state, 'applied');
  assert.deepEqual(result.result.commitDeferredRepositories, [task.repositories[0].id]);
  assert.equal((await runGit(tree.path, ['log', '-1', '--pretty=%s'])).stdout.trim(), 'Add lines');
  assert.equal(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'),
    local.replace('line 1\n', 'returned line\n'));
});

test('multi-repository apply preflights every repository before touching the first', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-atomic-multi-apply-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstPath = await createRepository(path.join(root, 'first'));
  const secondPath = await createRepository(path.join(root, 'second'));
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const task = await tasks.createTask({
    taskText: 'Change both greetings.',
    autoApply: false,
    repositories: [{ path: firstPath }, { path: secondPath }],
  });

  const patches = new Map();
  for (const [repositoryPath, greeting] of [
    [firstPath, 'hello from first result\n'],
    [secondPath, 'hello from second result\n'],
  ]) {
    await fs.writeFile(path.join(repositoryPath, 'hello.txt'), greeting);
    const { stdout: patchBody } = await runGit(repositoryPath, ['diff', '--binary', '--', 'hello.txt']);
    const taskRepository = task.repositories.find(
      (repository) => path.resolve(repository.path) === path.resolve(repositoryPath),
    );
    patches.set(taskRepository.id, patchBody);
    await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'hello\n');
  }

  const results = new ResultService(tasks);
  const ready = await ingestDownloadedText(
    results,
    tasks,
    task,
    plainTextMultiRepositoryResult(task, patches, 'feat(workspace): update both greetings'),
  );
  assert.equal(ready.state, 'ready');

  await fs.writeFile(path.join(secondPath, 'hello.txt'), 'local work that must be preserved\n');
  const conflicted = await results.apply(task.taskId);
  assert.equal(conflicted.state, 'conflicted');
  assert.equal(await fs.readFile(path.join(firstPath, 'hello.txt'), 'utf8'), 'hello\n');
  assert.equal(
    await fs.readFile(path.join(secondPath, 'hello.txt'), 'utf8'),
    'local work that must be preserved\n',
  );
  assert.equal(conflicted.result.conflicts.length, 1);
  assert.equal(
    conflicted.result.conflicts[0].repositoryId,
    task.repositories.find((repository) => (
      path.resolve(repository.path) === path.resolve(secondPath)
    )).id,
  );
});

test('results apply and commit after the coding tree HEAD advances', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-advanced-head-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);
  const tree = await trees.create(repositoryPath, 'Advanced head');
  const task = await tasks.createTask({
    taskText: 'Update the greeting.', repositories: [{ path: tree.path }], tree, autoApply: true,
  });

  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${task.repositories[0].id}.bundle`);
  const clonePath = path.join(root, 'chatgpt-advanced');
  await runGit(root, ['clone', bundlePath, clonePath]);
  await runGit(clonePath, ['checkout', '--detach', task.repositories[0].baseCommit]);
  await fs.writeFile(path.join(clonePath, 'hello.txt'), 'hello from ChatGPT\n');
  const { stdout: patchBody } = await runGit(clonePath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);

  await fs.writeFile(path.join(tree.path, 'advanced.txt'), 'newer tree commit\n');
  await runGit(tree.path, ['add', 'advanced.txt']);
  await runGit(tree.path, ['commit', '-m', 'chore: advance coding tree']);

  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patchBody, 'fix(greeting): apply after advanced head'));
  assert.equal(result.state, 'applied');
  assert.equal(await fs.readFile(path.join(tree.path, 'advanced.txt'), 'utf8'), 'newer tree commit\n');
  assert.equal(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'), 'hello from ChatGPT\n');
  assert.equal((await runGit(tree.path, ['log', '-1', '--pretty=%s'])).stdout.trim(), 'fix(greeting): apply after advanced head');
});

test('conflict resolution reapplies a result blocked by dirty changes before packaging', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-conflict-reapply-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const tasks = new TaskService(dataRoot);
  await tasks.initialize();

  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.',
    repositories: [repository],
    autoApply: true,
  });

  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${repository.id}.bundle`);
  const clonePath = path.join(root, 'chatgpt-conflict-reapply');
  await runGit(root, ['clone', bundlePath, clonePath]);
  await runGit(clonePath, ['checkout', '--detach', task.repositories[0].baseCommit]);
  await fs.writeFile(path.join(clonePath, 'hello.txt'), 'ChatGPT version\n');
  const { stdout: patchBody } = await runGit(clonePath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'local version\n');
  const conflicted = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patchBody));
  assert.equal(conflicted.state, 'conflicted');
  assert.equal(conflicted.result.conflicts[0].applyAttempted, false);
  assert.equal((await runGit(repositoryPath, ['diff', '--cached', '--name-only'])).stdout.trim(), '');

  const results = new ResultService(tasks);
  await results.prepareConflictResolution(task.taskId);
  assert.equal((await runGit(repositoryPath, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim(), 'hello.txt');
  const unmergedIndex = (await runGit(repositoryPath, ['ls-files', '-u', '--', 'hello.txt'])).stdout;
  assert.match(unmergedIndex, /\b1\thello\.txt/);
  assert.match(unmergedIndex, /\b2\thello\.txt/);
  assert.match(unmergedIndex, /\b3\thello\.txt/);
  assert.equal((await runGit(repositoryPath, ['status', '--porcelain'])).stdout.trim(), 'UU hello.txt');
  assert.match(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), /<<<<<<<|>>>>>>>/);

  // Retrying the resolution action must reuse existing conflict entries
  // instead of blocking before the task package can be created.
  const reusedConflict = await results.prepareConflictResolution(task.taskId);
  assert.equal(reusedConflict.isClean, false);
  assert.equal((await runGit(repositoryPath, ['status', '--porcelain'])).stdout.trim(), 'UU hello.txt');

  const resolutionTask = await tasks.createTask({
    taskText: 'Resolve the supplied merge conflict.',
    repositories: [{ path: repositoryPath }],
    autoApply: false,
    resolvesTaskId: task.taskId,
    conflictContext: {
      originalTaskId: task.taskId,
      error: conflicted.result.conflicts[0].error,
      files: conflicted.result.conflicts[0].files,
      patches: conflicted.result.patches,
    },
  });
  const resolutionClone = path.join(root, 'chatgpt-resolution-reapply');
  const resolutionBundle = path.join(
    tasks.taskDirectory(resolutionTask.taskId), 'repositories', `${resolutionTask.repositories[0].id}.bundle`,
  );
  await runGit(root, ['clone', resolutionBundle, resolutionClone]);
  await runGit(resolutionClone, ['checkout', '--detach', resolutionTask.repositories[0].baseCommit]);
  assert.match(await fs.readFile(path.join(resolutionClone, 'hello.txt'), 'utf8'), /<<<<<<<|>>>>>>>/);
});

test('conflicting results remain in the tree and can be resubmitted with unstaged context', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-conflict-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);
  const tree = await trees.create(repositoryPath, 'Conflict flow');
  const task = await tasks.createTask({
    taskText: 'Change the greeting one way.', repositories: [{ path: tree.path }], tree, autoApply: true,
  });

  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${task.repositories[0].id}.bundle`);
  const clonePath = path.join(root, 'chatgpt-conflict');
  await runGit(root, ['clone', bundlePath, clonePath]);
  await runGit(clonePath, ['checkout', '--detach', task.repositories[0].baseCommit]);
  await fs.writeFile(path.join(clonePath, 'hello.txt'), 'ChatGPT version\n');
  const { stdout: patchBody } = await runGit(clonePath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);

  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'newer coding tree version\n');
  await runGit(tree.path, ['add', 'hello.txt']);
  await runGit(tree.path, ['commit', '-m', 'chore: change the same greeting']);
  const conflicted = await ingestDownloadedText(new ResultService(tasks), tasks, task, plainTextResult(task, patchBody, 'fix(greeting): change greeting'));
  assert.equal(conflicted.state, 'conflicted');
  assert.match(conflicted.error, /retry the saved result/i);
  assert.deepEqual(conflicted.result.conflicts[0].files, ['hello.txt']);
  assert.equal(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'), 'newer coding tree version\n');
  await new ResultService(tasks).prepareConflictResolution(task.taskId);
  assert.match(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'), /<<<<<<<|>>>>>>>/);

  const resolutionTask = await tasks.createTask({
    taskText: 'Resolve the supplied merge conflict.',
    repositories: [{ path: tree.path }],
    tree,
    autoApply: true,
    resolvesTaskId: task.taskId,
    conflictContext: {
      originalTaskId: task.taskId,
      error: conflicted.result.conflicts[0].error,
      files: conflicted.result.conflicts[0].files,
      patches: conflicted.result.patches,
    },
  });
  assert.equal(resolutionTask.repositories[0].workingChanges, true);
  assert.equal(resolutionTask.resolvesTaskId, task.taskId);
  const resolutionZip = new AdmZip(resolutionTask.packagePath);
  assert.ok(resolutionZip.getEntry('CONFLICTS.md'));
  assert.ok(resolutionZip.getEntry(`conflicts/${task.repositories[0].id}.patch`));

  const resolutionBundle = path.join(
    tasks.taskDirectory(resolutionTask.taskId), 'repositories', `${resolutionTask.repositories[0].id}.bundle`,
  );
  const resolutionClone = path.join(root, 'chatgpt-resolution');
  await runGit(root, ['clone', resolutionBundle, resolutionClone]);
  await runGit(resolutionClone, ['checkout', '--detach', resolutionTask.repositories[0].baseCommit]);
  assert.match(await fs.readFile(path.join(resolutionClone, 'hello.txt'), 'utf8'), /<<<<<<<|>>>>>>>/);
  await fs.writeFile(path.join(resolutionClone, 'hello.txt'), 'resolved greeting\n');
  const { stdout: resolutionPatch } = await runGit(resolutionClone, [
    'diff', '--binary', resolutionTask.repositories[0].baseCommit, '--', '.',
  ]);
  const resolved = await ingestDownloadedText(new ResultService(tasks), tasks, resolutionTask, plainTextResult(resolutionTask, resolutionPatch, 'fix(greeting): resolve concurrent changes'));
  assert.equal(resolved.state, 'applied');
  assert.equal(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'), 'resolved greeting\n');
  assert.equal((await runGit(tree.path, ['status', '--porcelain'])).stdout, '');

  const resolvedOriginal = await tasks.getTask(task.taskId);
  assert.equal(resolvedOriginal.state, 'resolved');
  assert.equal(resolvedOriginal.error, null);
  assert.equal(resolvedOriginal.resolutionTaskId, resolutionTask.taskId);
  assert.ok(Number.isFinite(Date.parse(resolvedOriginal.resolvedAt)));
});

test('a conflict-resolution result falls back to the original repository when its worktree is deleted', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-resolution-target-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);

  const tree = await trees.create(repositoryPath, 'Resolution target');
  const originalTask = await tasks.createTask({
    taskText: 'Change the greeting.',
    repositories: [{ path: tree.path }],
    tree,
    autoApply: false,
  });
  await tasks.updateTask(originalTask.taskId, {
    state: 'conflicted',
    error: 'The result could not be applied cleanly.',
    result: { conflicts: [{ repositoryId: originalTask.repositories[0].id, files: ['hello.txt'] }] },
  });
  const resolutionTask = await tasks.createTask({
    taskText: 'Resolve the greeting conflict.',
    repositories: [{ path: tree.path }],
    tree,
    autoApply: false,
    resolvesTaskId: originalTask.taskId,
  });

  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'resolved by ChatGPT\n');
  const { stdout: patchBody } = await runGit(tree.path, [
    'diff', '--binary', resolutionTask.repositories[0].baseCommit, '--', '.',
  ]);
  await runGit(tree.path, ['restore', 'hello.txt']);
  const resultDir = path.join(tasks.taskDirectory(resolutionTask.taskId), 'result');
  await fs.mkdir(resultDir, { recursive: true });
  const patchPath = path.join(resultDir, `${resolutionTask.repositories[0].id}.patch`);
  await fs.writeFile(patchPath, patchBody);
  await tasks.updateTask(resolutionTask.taskId, {
    state: 'ready',
    result: {
      summary: 'Resolved the greeting conflict.',
      commitMessage: 'fix(greeting): resolve concurrent changes',
      transport: 'downloaded-text-file',
      patches: [{
        id: resolutionTask.repositories[0].id,
        baseCommit: resolutionTask.repositories[0].baseCommit,
        patchEncoding: 'base64',
        localPath: patchPath,
      }],
    },
  });

  await trees.remove(tree.id, true);
  const resolved = await new ResultService(tasks).apply(resolutionTask.taskId);
  assert.equal(resolved.state, 'applied');
  assert.equal(resolved.treeId, null);
  assert.equal(resolved.repositories[0].path, await fs.realpath(repositoryPath));
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'resolved by ChatGPT\n');
  assert.equal((await tasks.getTask(originalTask.taskId)).state, 'resolved');
});

test('a conflicted result can be retried after the target is cleaned up', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-conflict-retry-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const tasks = new TaskService(dataRoot);
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [repository], autoApply: true,
  });

  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${repository.id}.bundle`);
  const clonePath = path.join(root, 'chatgpt-retry');
  await runGit(root, ['clone', bundlePath, clonePath]);
  await runGit(clonePath, ['checkout', '--detach', repository.baseCommit]);
  await fs.writeFile(path.join(clonePath, 'hello.txt'), 'ChatGPT version\n');
  const { stdout: patchBody } = await runGit(clonePath, [
    'diff', '--binary', repository.baseCommit, '--', '.',
  ]);

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'temporary conflicting change\n');
  const results = new ResultService(tasks);
  let current = await ingestDownloadedText(results, tasks, task, plainTextResult(task, patchBody));
  assert.equal(current.state, 'conflicted');
  assert.match(current.error, /retry the saved result/i);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'temporary conflicting change\n');

  await runGit(repositoryPath, ['restore', 'hello.txt']);
  current = await results.apply(task.taskId);
  assert.equal(current.state, 'applied');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'ChatGPT version\n');
});

test('an unborn repository is snapshotted without changing the source and accepts its result', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-unborn-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'brand-new-repository');
  await fs.mkdir(repositoryPath, { recursive: true });
  await runGit(repositoryPath, ['init', '-b', 'main']);
  await runGit(repositoryPath, ['config', 'user.email', 'patchwork@example.invalid']);
  await runGit(repositoryPath, ['config', 'user.name', 'Patchwork Test']);
  await fs.writeFile(path.join(repositoryPath, '.gitignore'), 'ignored.txt\n');
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'uncommitted hello\n');
  await fs.writeFile(path.join(repositoryPath, 'ignored.txt'), 'do not package\n');

  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const inspected = (await tasks.inspectRepositories([repositoryPath]))[0];
  assert.equal(inspected.hasHead, false);
  assert.equal(inspected.isClean, false);
  const { stdout: statusBefore } = await runGit(repositoryPath, ['status', '--porcelain=v1', '--untracked-files=all']);

  const task = await tasks.createTask({
    taskText: 'Update the uncommitted greeting.',
    repositories: [inspected],
    autoApply: false,
  });
  const taskRepository = task.repositories[0];
  assert.equal(taskRepository.isSnapshot, true);
  assert.equal(taskRepository.sourceHead, null);
  assert.match(taskRepository.baseCommit, /^[0-9a-f]{40}$/);
  const { stdout: statusAfter } = await runGit(repositoryPath, ['status', '--porcelain=v1', '--untracked-files=all']);
  assert.equal(statusAfter, statusBefore);
  await assert.rejects(runGit(repositoryPath, ['rev-parse', '--verify', 'HEAD']), /single revision/);

  const clonePath = path.join(root, 'chatgpt-workspace');
  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${taskRepository.id}.bundle`);
  await runGit(root, ['clone', bundlePath, clonePath]);
  assert.equal(await fs.readFile(path.join(clonePath, 'hello.txt'), 'utf8'), 'uncommitted hello\n');
  await assert.rejects(fs.stat(path.join(clonePath, 'ignored.txt')), { code: 'ENOENT' });
  await fs.writeFile(path.join(clonePath, 'hello.txt'), 'updated by ChatGPT\n');
  const { stdout: patchBody } = await runGit(clonePath, [
    'diff', '--binary', taskRepository.baseCommit, '--', '.',
  ]);

  const resultText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Updated the uncommitted greeting.',
    commitMessage: 'fix(greeting): update the uncommitted greeting',
    repositories: [{
      id: taskRepository.id,
      baseCommit: taskRepository.baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patchBody).toString('base64'),
    }],
  })}\nPATCHWORK_RESULT_END`;

  const results = new ResultService(tasks);
  let current = await ingestDownloadedText(results, tasks, task, resultText);
  assert.equal(current.state, 'ready');
  current = await results.apply(task.taskId);
  assert.equal(current.state, 'applied');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'updated by ChatGPT\n');
  current = await results.rollback(task.taskId);
  assert.equal(current.state, 'rolled-back');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'uncommitted hello\n');
});

test('a matching ChatGPT result validates, applies, and rolls back', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-result-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [repository], autoApply: false,
  });

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'hello from ChatGPT\n');
  const { stdout: patchBody } = await runGit(repositoryPath, ['diff', '--binary', task.repositories[0].baseCommit, '--', '.']);
  await runGit(repositoryPath, ['restore', 'hello.txt']);

  const resultText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Updated the greeting.',
    commitMessage: 'fix(greeting): update the greeting',
    repositories: [{
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patchBody).toString('base64'),
    }],
  })}\nPATCHWORK_RESULT_END`;

  const results = new ResultService(tasks);
  let current = await ingestDownloadedText(results, tasks, task, resultText);
  assert.equal(current.state, 'ready');
  assert.match(current.result.patches[0].stat, /hello\.txt/);
  current = await results.apply(task.taskId);
  assert.equal(current.state, 'applied');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'hello from ChatGPT\n');
  current = await results.rollback(task.taskId);
  assert.equal(current.state, 'rolled-back');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'hello\n');
});

test('an applied source task accepts a newer cumulative follow-up result', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-follow-up-result-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting, then refine it in follow-up messages.',
    repositories: [repository],
    autoApply: false,
  });
  const results = new ResultService(tasks);

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'first result\n');
  const { stdout: firstPatch } = await runGit(repositoryPath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);
  await runGit(repositoryPath, ['restore', 'hello.txt']);
  const firstText = plainTextResult(task, firstPatch, 'feat(greeting): add first result');

  let current = await ingestDownloadedText(results, tasks, task, firstText);
  current = await results.apply(task.taskId);
  assert.equal(current.state, 'applied');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'first result\n');
  assert.match(current.result.contentHash, /^[0-9a-f]{64}$/);
  const firstContentHash = current.result.contentHash;
  assert.match(current.result.appliedRepositories[0].fingerprintAfter, /^[0-9a-f]{64}$/);

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'refined follow-up result\n');
  const { stdout: secondPatch } = await runGit(repositoryPath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'first result\n');
  const secondText = plainTextResult(task, secondPatch, 'feat(greeting): refine result');

  current = await ingestDownloadedText(results, tasks, task, secondText);
  assert.equal(current.state, 'ready');
  assert.equal(current.appliedResult.contentHash, firstContentHash);
  current = await results.apply(task.taskId);
  assert.equal(current.state, 'applied');
  assert.equal(current.appliedResult, null);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'refined follow-up result\n');

  const duplicate = await ingestDownloadedText(results, tasks, task, secondText);
  assert.equal(duplicate.state, 'applied', 're-reading the same generated result must not reopen the task');

  current = await results.rollback(task.taskId);
  assert.equal(current.state, 'rolled-back');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'hello\n');
});

test('an invalid Agent follow-up preserves the previously applied result', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-follow-up-invalid-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Apply the first result, then continue the same task safely.',
    repositories: [repository],
    autoApply: false,
  });
  const results = new ResultService(tasks);

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'first result\n');
  const { stdout: firstPatch } = await runGit(repositoryPath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);
  await runGit(repositoryPath, ['restore', 'hello.txt']);
  let current = await ingestDownloadedText(results, tasks, task, plainTextResult(task, firstPatch, 'feat(task): apply first result'));
  current = await results.apply(task.taskId);
  const firstContentHash = current.result.contentHash;
  assert.equal(current.state, 'applied');

  const conversationId = '7b4d9e8a-8f3c-4c9e-8d7b-2e5a6f7c8b99';
  const conversationUrl = `https://chatgpt.com/c/${conversationId}`;
  await tasks.updateTask(task.taskId, { conversationId, conversationUrl });
  const followUp = await tasks.createFollowUp(task.taskId, {
    mode: 'agent',
    prompt: 'Refine the applied result.',
    model: 'luna',
    reasoningMode: 'medium',
  });
  const submitted = await tasks.markFollowUpSubmitted(task.taskId, followUp.activeTurnId, {
    conversationId,
    conversationUrl,
  });

  const invalidResult = plainTextResult(submitted, firstPatch, 'feat(task): invalid follow-up result')
    .replace(repository.baseCommit, '0'.repeat(repository.baseCommit.length));
  await assert.rejects(
    ingestDownloadedText(results, tasks, submitted, invalidResult),
    /patch targets the wrong base commit/i,
  );

  current = await tasks.getTask(task.taskId);
  assert.equal(current.state, 'applied');
  assert.equal(current.result.contentHash, firstContentHash);
  assert.equal(current.activeTurnId, null);
  assert.equal(current.turns.at(-1).state, 'failed');
  assert.match(current.turns.at(-1).error, /Follow-up result ignored/i);
  assert.equal(current.appliedResult, null, 'the existing applied result remains the active result record');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'first result\n');
});

test('coding tree follow-up results accumulate commits and roll back as one task', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-tree-follow-up-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);
  const tree = await trees.create(repositoryPath, 'Follow-up result tree');
  const task = await tasks.createTask({
    taskText: 'Change the tree greeting and accept later refinements.',
    repositories: [{ path: tree.path }],
    tree,
    autoApply: false,
  });
  const results = new ResultService(tasks);

  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'tree first result\n');
  const { stdout: firstPatch } = await runGit(tree.path, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);
  await runGit(tree.path, ['restore', 'hello.txt']);
  await ingestDownloadedText(
    results, tasks, task, plainTextResult(task, firstPatch, 'feat(tree): add first result'),
  );
  let current = await results.apply(task.taskId);
  assert.equal(current.result.commits.length, 1);
  const firstCommit = current.result.commits[0].commit;

  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'tree refined result\n');
  const { stdout: secondPatch } = await runGit(tree.path, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);
  await runGit(tree.path, ['restore', 'hello.txt']);
  await ingestDownloadedText(
    results, tasks, task, plainTextResult(task, secondPatch, 'feat(tree): refine result'),
  );
  current = await results.apply(task.taskId);
  assert.equal(current.result.commits.length, 2);
  assert.equal(current.result.commits[0].commit, firstCommit);
  assert.equal(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'), 'tree refined result\n');

  current = await results.rollback(task.taskId);
  assert.equal(current.state, 'rolled-back');
  assert.equal(current.result.reverts.length, 2);
  assert.equal(await fs.readFile(path.join(tree.path, 'hello.txt'), 'utf8'), 'hello\n');
});

test('a downloaded text result file validates and applies automatically', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-text-result-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [repository], autoApply: true,
  });

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'plain text result\n');
  const { stdout: patchBody } = await runGit(repositoryPath, ['diff', '--binary', task.repositories[0].baseCommit, '--', '.']);
  await runGit(repositoryPath, ['restore', 'hello.txt']);
  const responseText = `Implementation complete.\nPATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Changed the greeting through the downloaded result file.',
    commitMessage: 'fix(greeting): update the downloaded greeting',
    repositories: [{
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patchBody).toString('base64'),
    }],
  })}\nPATCHWORK_RESULT_END`;
  assert.equal(parsePlainTextResult(responseText).taskId, task.taskId);

  const results = new ResultService(tasks);
  const downloadedPath = path.join(root, task.resultFilename);
  await fs.writeFile(downloadedPath, responseText);
  const current = await results.ingestTextFile(task.taskId, downloadedPath);
  assert.equal(current.state, 'applied');
  assert.equal(current.result.transport, 'plain-text-base64');
  assert.equal(current.result.downloadedPath, downloadedPath);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'plain text result\n');
});

test('plain-text result fields may mention the result end marker', () => {
  const responseText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: 'task-with-marker-reference',
    status: 'completed',
    summary: 'The payload includes the required PATCHWORK_RESULT_END marker.',
    commitMessage: 'fix(results): preserve marker references in metadata',
    repositories: [],
  })}\nPATCHWORK_RESULT_END`;

  assert.equal(parsePlainTextResult(responseText).taskId, 'task-with-marker-reference');
});

test('legacy whole-payload base64 results remain ingestible', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-legacy-text-result-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [repository], autoApply: true,
  });

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'legacy text result\n');
  const { stdout: patchBody } = await runGit(repositoryPath, ['diff', '--binary', task.repositories[0].baseCommit, '--', '.']);
  await runGit(repositoryPath, ['restore', 'hello.txt']);
  const payload = {
    taskId: task.taskId,
    repositories: [{ id: repository.id, patch: patchBody }],
    commitMessage: 'fix(results): accept legacy downloaded results',
  };
  const responseText = `PATCHWORK_RESULT_V1\n${Buffer.from(JSON.stringify(payload)).toString('base64')}`;

  const parsed = parsePlainTextResult(responseText);
  assert.equal(parsed.taskId, task.taskId);
  assert.equal(parsed.transport, 'legacy-whole-payload-base64');

  const results = new ResultService(tasks);
  const downloadedPath = path.join(root, task.resultFilename);
  await fs.writeFile(downloadedPath, responseText);
  const current = await results.ingestTextFile(task.taskId, downloadedPath);
  assert.equal(current.state, 'applied');
  assert.equal(current.result.transport, 'plain-text-base64');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'legacy text result\n');
});

test('a corrected result can replace an invalid result on a failed task', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-result-retry-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Retry a malformed result.', repositories: [repository], autoApply: false,
  });
  const results = new ResultService(tasks);

  await assert.rejects(
    results.ingestResult(task.taskId, 'Rejecting malformed result…', (current) => (
      results.readPlainTextResult(current, 'PATCHWORK_RESULT_V1\n{"broken":\nPATCHWORK_RESULT_END')
    )),
    /invalid JSON/,
  );
  assert.equal((await tasks.getTask(task.taskId)).state, 'failed');

  const responseText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Recovered the corrected result.',
    commitMessage: 'fix(results): retry a corrected result',
    repositories: [{
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: '',
    }],
  })}\nPATCHWORK_RESULT_END`;
  const recovered = await results.ingestResult(task.taskId, 'Retrying corrected result…', (current) => (
    results.readPlainTextResult(current, responseText)
  ));

  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.error, null);
});

test('coding trees commit task results, accept follow-ups, and squash merge', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-tree-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);

  const tree = await trees.create(repositoryPath, 'Modern source control');
  assert.equal(tree.clean, true);
  assert.match(tree.branch, /^patchwork\/modern-source-control-/);
  const chatgptProject = {
    id: 'g-p-modern-source-control',
    shortUrl: 'g-p-modern-source-control',
    name: 'Modern source control project',
  };
  const task = await tasks.createTask({
    taskText: 'Change the greeting in the coding tree.',
    repositories: [{ path: tree.path }],
    tree,
    autoApply: true,
    chatgptProject,
  });
  await trees.attachTask(tree.id, task.taskId, chatgptProject);
  assert.deepEqual((await trees.get(tree.id)).chatgptProject, chatgptProject);

  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'changed in coding tree\n');
  const { stdout: patchBody } = await runGit(tree.path, ['diff', '--binary', task.repositories[0].baseCommit, '--', '.']);
  await runGit(tree.path, ['restore', 'hello.txt']);
  const responseText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Changed the coding-tree greeting.',
    commitMessage: 'feat(greeting): update coding tree message',
    repositories: [{
      id: task.repositories[0].id,
      baseCommit: task.repositories[0].baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patchBody).toString('base64'),
    }],
  })}\nPATCHWORK_RESULT_END`;
  const result = await ingestDownloadedText(new ResultService(tasks), tasks, task, responseText);
  assert.equal(result.state, 'applied');
  assert.match(result.result.commits[0].commit, /^[0-9a-f]{40}$/);
  assert.equal((await runGit(tree.path, ['log', '-1', '--pretty=%s'])).stdout.trim(), 'feat(greeting): update coding tree message');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'hello\n');

  const followUp = await tasks.createTask({
    taskText: 'Follow up on the same tree.', repositories: [{ path: tree.path }], tree, autoApply: true,
  });
  assert.equal(followUp.repositories[0].baseCommit, result.result.commits[0].commit);

  const request = await trees.buildMergeRequest(tree.id);
  assert.equal(request.resultFilename, mergeResultFilename(tree.id));
  assert.deepEqual(request.chatgptProject, chatgptProject);
  assert.match(request.prompt, /feat\(greeting\): update coding tree message/);
  assert.match(request.prompt, /UTF-8 plain-text file/);
  assert.match(request.prompt, new RegExp(mergeResultFilename(tree.id)));
  assert.match(request.prompt, /Do not paste the PATCHWORK_MERGE_V1 envelope into the chat/);
  assert.match(request.prompt, /apply the squash merge automatically/);
  await trees.markMergeSubmitted(tree.id, 'https://chatgpt.com/c/example');
  let mergeState = await trees.markMergeFailed(tree.id, new Error('Conflicting change'));
  assert.equal(mergeState.mergeState, 'failed');
  assert.equal(mergeState.mergeError, 'Conflicting change');
  mergeState = await trees.clearMergeFailure(tree.id);
  assert.equal(mergeState.mergeState, null);
  assert.equal(mergeState.mergeError, null);
  const mergeText = `PATCHWORK_MERGE_V1\n${JSON.stringify({
    schemaVersion: 1,
    treeId: tree.id,
    summary: 'Updated the greeting.',
    commitMessage: 'feat(greeting): modernize greeting behavior',
  })}\nPATCHWORK_MERGE_END`;
  assert.equal(parseMergeResult(mergeText, tree.id).commitMessage, 'feat(greeting): modernize greeting behavior');
  await fs.writeFile(path.join(repositoryPath, 'local-staged.txt'), 'keep staged\n');
  await runGit(repositoryPath, ['add', 'local-staged.txt']);
  await fs.writeFile(path.join(repositoryPath, 'local-untracked.txt'), 'keep untracked\n');
  const merged = await trees.mergeFromText(tree.id, mergeText);
  assert.match(merged.commit, /^[0-9a-f]{40}$/);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'changed in coding tree\n');
  assert.equal((await runGit(repositoryPath, ['log', '-1', '--pretty=%s'])).stdout.trim(), 'feat(greeting): modernize greeting behavior');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'local-staged.txt'), 'utf8'), 'keep staged\n');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'local-untracked.txt'), 'utf8'), 'keep untracked\n');
  const { stdout: restoredStatus } = await runGit(repositoryPath, ['status', '--porcelain=v1']);
  assert.match(restoredStatus, /^A  local-staged\.txt$/m);
  assert.match(restoredStatus, /^\?\? local-untracked\.txt$/m);
  assert.equal((await trees.list()).length, 0);
});

test('coding tree merge leaves conflicting source changes untouched', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-tree-conflict-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const trees = new WorktreeService(path.join(root, 'data'));
  const tree = await trees.create(repositoryPath, 'Conflicting source changes');
  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'tree version\n');
  await runGit(tree.path, ['add', 'hello.txt']);
  await runGit(tree.path, ['commit', '-m', 'feat: update hello in tree']);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'local version\n');
  const { stdout: headBefore } = await runGit(repositoryPath, ['rev-parse', 'HEAD']);
  const mergeText = `PATCHWORK_MERGE_V1\n${JSON.stringify({
    schemaVersion: 1,
    treeId: tree.id,
    summary: 'Update hello.',
    commitMessage: 'feat: update hello',
  })}\nPATCHWORK_MERGE_END`;

  await assert.rejects(
    trees.mergeFromText(tree.id, mergeText),
    /conflicts with local changes.*left unchanged/i,
  );
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'local version\n');
  assert.equal((await runGit(repositoryPath, ['rev-parse', 'HEAD'])).stdout, headBefore);
  assert.match((await runGit(repositoryPath, ['status', '--porcelain=v1'])).stdout, /^ M hello\.txt$/m);
  assert.equal((await runGit(repositoryPath, ['stash', 'list'])).stdout, '');
  assert.equal((await trees.list()).length, 1);

  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'combined version\n');
  await runGit(tree.path, ['add', 'hello.txt']);
  await runGit(tree.path, ['commit', '-m', 'fix: reconcile local hello change']);
  await trees.clearMergeFailure(tree.id, await fingerprintRepository(repositoryPath));
  const merged = await trees.mergeFromText(tree.id, mergeText);
  assert.match(merged.commit, /^[0-9a-f]{40}$/);
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'combined version\n');
  assert.equal((await runGit(repositoryPath, ['status', '--porcelain=v1'])).stdout, '');
  assert.equal((await runGit(repositoryPath, ['stash', 'list'])).stdout, '');
});

test('coding tree merge combines tree-only insertions with nearby source edits', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-insertion-merge-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  await fs.writeFile(path.join(repositoryPath, 'workflow.test.js'), [
    "test('limit notice', () => {});",
    '',
    "test('downloaded result validates', () => {});",
    '',
  ].join('\n'));
  await runGit(repositoryPath, ['add', 'workflow.test.js']);
  await runGit(repositoryPath, ['commit', '-m', 'test: add workflow coverage']);

  const trees = new WorktreeService(path.join(root, 'data'));
  const tree = await trees.create(repositoryPath, 'Compatible neighboring edits');
  await fs.writeFile(path.join(tree.path, 'workflow.test.js'), [
    "test('limit notice', () => {});",
    '',
    "test('thinking dialog', () => {});",
    '',
    "test('downloaded result validates', () => {});",
    '',
  ].join('\n'));
  await runGit(tree.path, ['add', 'workflow.test.js']);
  await runGit(tree.path, ['commit', '-m', 'test: cover thinking dialog']);

  await fs.writeFile(path.join(repositoryPath, 'workflow.test.js'), [
    "test('limit notice', () => {});",
    '',
    "test('downloaded result file validates', () => {});",
    '',
  ].join('\n'));
  await runGit(repositoryPath, ['add', 'workflow.test.js']);
  await runGit(repositoryPath, ['commit', '-m', 'fix: clarify downloaded result coverage']);

  const merged = await trees.mergeFromText(tree.id, `PATCHWORK_MERGE_V1\n${JSON.stringify({
    schemaVersion: 1,
    treeId: tree.id,
    summary: 'Combine compatible workflow tests.',
    commitMessage: 'test: combine workflow coverage',
  })}\nPATCHWORK_MERGE_END`);
  assert.match(merged.commit, /^[0-9a-f]{40}$/);
  const combined = await fs.readFile(path.join(repositoryPath, 'workflow.test.js'), 'utf8');
  assert.match(combined, /thinking dialog/);
  assert.match(combined, /downloaded result file validates/);
});

test('a resolved tree can immediately prepare the resumed final merge', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-resumed-merge-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const trees = new WorktreeService(path.join(root, 'data'));
  const tree = await trees.create(repositoryPath, 'Resume final merge');
  await fs.writeFile(path.join(tree.path, 'hello.txt'), 'resolved tree\n');
  await runGit(tree.path, ['add', 'hello.txt']);
  await runGit(tree.path, ['commit', '-m', 'fix: resolve final merge']);
  await trees.markMergeFailed(tree.id, new Error('Initial merge conflict'));
  await trees.clearMergeFailure(tree.id);

  const request = await trees.buildMergeRequest(tree.id);
  assert.equal(request.treeId, tree.id);
  assert.match(request.prompt, /fix: resolve final merge/);
  assert.equal((await trees.list()).length, 1);
});

test('unmanaged Git worktrees are not added to the coding-tree catalog', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-discovered-tree-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const existingPath = path.join(root, 'existing-worktree');
  await runGit(repositoryPath, ['worktree', 'add', '-b', 'feature/existing-tree', existingPath]);
  await fs.writeFile(path.join(existingPath, 'existing.txt'), 'existing worktree\n');
  await runGit(existingPath, ['add', 'existing.txt']);
  await runGit(existingPath, ['commit', '-m', 'feat: add existing worktree change']);

  const trees = new WorktreeService(path.join(root, 'data'));
  await trees.initialize();
  assert.deepEqual(await trees.list(), []);
  assert.deepEqual(await trees.readRecords(), []);
  await assert.rejects(() => trees.get('git-external-tree'), /selected coding tree no longer exists/);
  assert.equal((await fs.stat(existingPath)).isDirectory(), true);
});

test('tree listing reads explicit records without invoking repository discovery', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-discovery-coalesce-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const trees = new WorktreeService(path.join(root, 'data'), () => {});
  await trees.initialize();
  assert.deepEqual(await trees.list(), []);
});

test('creating a task tree with the same repository and name reuses the existing tree', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-reused-tree-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const trees = new WorktreeService(path.join(root, 'data'));

  const first = await trees.create(repositoryPath, 'Polish');
  const reused = await trees.create(repositoryPath, '  polish  ');

  assert.equal(reused.id, first.id);
  assert.equal(reused.path, first.path);
  assert.equal((await trees.readRecords()).length, 1);
  const { stdout } = await runGit(repositoryPath, ['worktree', 'list', '--porcelain']);
  assert.equal((stdout.match(/^worktree /gm) || []).length, 2);
});

test('Git porcelain worktree records parse paths and branches', () => {
  const parsed = parseWorktreeList([
    'worktree /repo', 'HEAD a'.padEnd(45, 'a'), 'branch refs/heads/main', '',
    'worktree /repo-feature', 'HEAD b'.padEnd(45, 'b'), 'branch refs/heads/feature/test', '',
  ].join('\0'));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].path, '/repo');
  assert.equal(parsed[1].branch, 'refs/heads/feature/test');
});

test('commit messages used for coding trees must be conventional', () => {
  assert.equal(validateCommitMessage('fix(parser): preserve blank lines'), 'fix(parser): preserve blank lines');
  assert.throws(() => validateCommitMessage('Updated the parser'), /Conventional Commit/);
});

test('source control stages, diffs, commits, and records history', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-git-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'changed greeting\n');
  await fs.writeFile(path.join(repositoryPath, 'new-file.txt'), 'brand new\n');

  const git = new GitService(path.join(root, 'data'));
  await git.initialize();
  await git.addRepositories([repositoryPath]);
  let status = await git.status(repositoryPath);
  assert.equal(status.unstagedCount, 2);
  const initialFingerprint = (await git.status(repositoryPath, { includeFingerprint: true })).changeFingerprint;
  assert.match(initialFingerprint, /^[0-9a-f]{64}$/);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'changed greeting again\n');
  const changedFingerprint = (await git.status(repositoryPath, { includeFingerprint: true })).changeFingerprint;
  assert.notEqual(changedFingerprint, initialFingerprint);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'changed greeting\n');
  assert.equal((await git.status(repositoryPath)).changeFingerprint, undefined);
  assert.equal(status.stagedCount, 0);
  let diff = await git.diff(repositoryPath, 'hello.txt', false);
  assert.match(diff.content, /changed greeting/);
  assert.equal(diff.beforeLabel, 'Index');
  assert.equal(diff.afterLabel, 'Working Tree');
  assert.equal(diff.rows.find((row) => row.beforeType === 'removed').beforeText, 'hello');
  assert.equal(diff.rows.find((row) => row.afterType === 'added').afterText, 'changed greeting');
  diff = await git.diff(repositoryPath, 'new-file.txt', false);
  assert.match(diff.content, /Untracked file/);
  assert.equal(diff.rows[0].beforeNumber, null);
  assert.equal(diff.rows[0].afterType, 'added');

  status = await git.stage(repositoryPath, ['hello.txt']);
  assert.equal(status.stagedCount, 1);
  diff = await git.diff(repositoryPath, 'hello.txt', true);
  assert.match(diff.content, /changed greeting/);
  assert.equal(diff.beforeLabel, 'HEAD');
  assert.equal(diff.afterLabel, 'Index');
  status = await git.unstage(repositoryPath, ['hello.txt']);
  assert.equal(status.stagedCount, 0);
  status = await git.stageAll(repositoryPath);
  assert.equal(status.stagedCount, 2);
  status = await git.commit(repositoryPath, 'Update the greeting');
  assert.equal(status.changes.length, 0);
  assert.equal(status.history[0].subject, 'Update the greeting');
  assert.equal((await git.listRepositories())[0].path, await fs.realpath(repositoryPath));

  await runGit(repositoryPath, ['mv', 'hello.txt', 'greeting.txt']);
  diff = await git.diff(repositoryPath, 'greeting.txt', true);
  assert.equal(diff.rows[0].beforeText, 'changed greeting');
  assert.equal(diff.rows[0].afterText, 'changed greeting');
  assert.equal(diff.rows[0].beforeType, 'unchanged');
  assert.equal(diff.rows[0].afterType, 'unchanged');
});

test('adding a repository does not re-inspect existing workspace repositories', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-add-repository-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstRepositoryPath = await createRepository(root);
  const secondRepositoryPath = await createRepository(path.join(root, 'other'));
  const git = new GitService(path.join(root, 'data'));
  await git.initialize();

  await git.addRepositories([firstRepositoryPath]);
  await fs.rename(firstRepositoryPath, `${firstRepositoryPath}-offline`);

  const added = await git.addRepositories([secondRepositoryPath]);
  assert.deepEqual(added.map((repository) => repository.path), [await fs.realpath(secondRepositoryPath)]);

  await fs.rename(`${firstRepositoryPath}-offline`, firstRepositoryPath);
});

test('source control status does not repeat repository discovery for history', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-status-discovery-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const git = new GitService(path.join(root, 'data'));
  await git.initialize();

  git.history = async () => {
    throw new Error('status should use its existing repository inspection');
  };
  const status = await git.status(repositoryPath);
  assert.equal(status.repository.isClean, true);
  assert.equal(status.history[0].subject, 'Initial commit');
});

test('source control keeps removed and discovered repositories in a durable picker catalog', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-known-repositories-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstRepositoryPath = await createRepository(root);
  const secondRepositoryPath = await createRepository(path.join(root, 'other'));
  const dataRoot = path.join(root, 'data');

  const git = new GitService(dataRoot);
  assert.equal((await git.addRepositories([firstRepositoryPath])).length, 1);
  await git.rememberRepositories([{ name: 'other-repository', path: secondRepositoryPath }]);
  await git.removeRepository(firstRepositoryPath);

  assert.deepEqual(await git.listRepositories(), []);
  const restarted = new GitService(dataRoot);
  assert.deepEqual(await restarted.listKnownRepositories(), [
    { name: 'other-repository', path: secondRepositoryPath },
    { name: 'sample-repository', path: firstRepositoryPath },
  ]);

  const legacyDataRoot = path.join(root, 'legacy-data');
  await fs.mkdir(legacyDataRoot);
  await fs.writeFile(path.join(legacyDataRoot, 'workspace.json'), `${JSON.stringify({
    repositories: [firstRepositoryPath],
  })}\n`);
  const migrated = new GitService(legacyDataRoot);
  await migrated.removeRepository(firstRepositoryPath);
  assert.deepEqual(await migrated.listKnownRepositories(), [
    { name: 'sample-repository', path: firstRepositoryPath },
  ], 'repositories from the old workspace format remain remembered after removal');
});

test('workspace catalog mutations serialize whole-document persistence', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-workspace-state-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstRepositoryPath = await createRepository(root);
  const secondRepositoryPath = await createRepository(path.join(root, 'other'));
  const git = new GitService(path.join(root, 'data'));
  await git.initialize();

  const writeWorkspaceState = git.writeWorkspaceState.bind(git);
  let firstWrite = true;
  git.writeWorkspaceState = async (state) => {
    if (firstWrite) {
      firstWrite = false;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return writeWorkspaceState(state);
  };

  await Promise.all([
    git.addRepositories([firstRepositoryPath]),
    git.rememberRepositories([{ name: 'other-repository', path: secondRepositoryPath }]),
  ]);
  assert.deepEqual((await git.listRepositories()).map((repository) => repository.path), [firstRepositoryPath]);
  assert.deepEqual((await git.listKnownRepositories()).sort((left, right) => left.path.localeCompare(right.path)), [
    { name: 'other-repository', path: secondRepositoryPath },
    { name: 'sample-repository', path: firstRepositoryPath },
  ].sort((left, right) => left.path.localeCompare(right.path)));
});

test('source control can unstage and create the first commit', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-git-unborn-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'unborn');
  await fs.mkdir(repositoryPath);
  await runGit(repositoryPath, ['init', '-b', 'main']);
  await runGit(repositoryPath, ['config', 'user.email', 'patchwork@example.invalid']);
  await runGit(repositoryPath, ['config', 'user.name', 'Patchwork Test']);
  await fs.writeFile(path.join(repositoryPath, 'first.txt'), 'first\n');

  const git = new GitService(path.join(root, 'data'));
  await git.initialize();
  let status = await git.stageAll(repositoryPath);
  assert.equal(status.stagedCount, 1);
  status = await git.unstageAll(repositoryPath);
  assert.equal(status.stagedCount, 0);
  status = await git.stageAll(repositoryPath);
  status = await git.commit(repositoryPath, 'Initial commit');
  assert.equal(status.repository.hasHead, true);
  assert.equal(status.history[0].subject, 'Initial commit');
});

test('porcelain parser represents files with staged and unstaged changes in both groups', () => {
  const [change] = parsePorcelainStatus('MM src/app.js\0');
  assert.equal(change.staged, true);
  assert.equal(change.unstaged, true);
  assert.equal(change.path, 'src/app.js');
});

test('source control compare rows align replacements for red and green split views', () => {
  const rows = buildCompareRows(
    'first\nbefore\nlast\n',
    'first\nafter\nlast\n',
    '@@ -2 +2 @@\n-before\n+after\n',
  );
  assert.deepEqual(rows.map((row) => [row.beforeText, row.beforeType, row.afterText, row.afterType]), [
    ['first', 'unchanged', 'first', 'unchanged'],
    ['before', 'removed', 'after', 'added'],
    ['last', 'unchanged', 'last', 'unchanged'],
  ]);
});

test('task packages contain instructions and Git bundles in one ZIP', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-package-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.',
    repositories: [repository],
    autoApply: false,
  });

  assert.match(task.packagePath, /\.zip$/);
  assert.equal(task.transport, 'zip-git-bundle');
  const archive = new AdmZip(task.packagePath);
  const entries = new Map(archive.getEntries().map((entry) => [entry.entryName, entry]));
  assert.ok(entries.has('AGENTS.md'));
  assert.ok(entries.has('TASK.md'));
  assert.ok(entries.has('manifest.json'));
  assert.ok(entries.has(`repositories/${repository.id}.bundle`));
  const manifest = JSON.parse(entries.get('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.taskId, task.taskId);
  assert.equal(manifest.repositories[0].baseCommit, repository.baseCommit);
  assert.equal(JSON.stringify(manifest).includes(repositoryPath), false);
  const agentInstructions = entries.get('AGENTS.md').getData().toString('utf8');
  assert.match(agentInstructions, /PATCHWORK_RESULT_V1/);
  assert.match(agentInstructions, new RegExp(`chatgpt-ide-result-${task.taskId}\\.txt`));
  assert.match(agentInstructions, /Never print the result envelope or patch contents/i);
  assert.match(agentInstructions, /Do not attempt any of the following/i);
  assert.match(agentInstructions, /running builds, tests, linters, type checks/i);
  assert.match(agentInstructions, /accessing package registries or other external network resources/i);
  assert.match(task.handoffPrompt, /Do not install dependencies or run builds, tests/i);
  assert.match(task.handoffPrompt, /Do not paste PATCHWORK_RESULT_V1/i);
  assert.equal(task.resultFilename, `chatgpt-ide-result-${task.taskId}.txt`);
});

test('task deletion removes history and task files', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-task-delete-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const tasks = new TaskService(dataRoot);
  await tasks.initialize();
  await tasks.saveTask({
    taskId: 'stuck-task',
    taskText: 'Stuck task',
    state: 'submitted',
    createdAt: '2026-08-16T12:00:00.000Z',
    repositories: [],
  });
  await fs.writeFile(path.join(tasks.taskDirectory('stuck-task'), 'chatgpt-ide-task-stuck-task.zip'), 'package');

  const deleted = await tasks.deleteTask('stuck-task');
  assert.equal(deleted.taskId, 'stuck-task');
  assert.deepEqual(await tasks.listTasks(), []);
  await assert.rejects(fs.access(tasks.taskDirectory('stuck-task')));
});

test('conflict resolution can recover a coding tree from the original task association', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-conflict-tree-recovery-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const trees = new WorktreeService(path.join(root, 'data'));
  const tree = await trees.create(repositoryPath, 'Recover conflict tree');
  const task = {
    taskId: 'conflicted-task',
    repositories: [{ path: tree.path, readOnly: false }],
  };
  await trees.attachTask(tree.id, task.taskId);

  const recovered = await trees.findForTask(task);
  assert.equal(recovered.id, tree.id);
  assert.equal(recovered.path, tree.path);
});

test('worktree lookup skips unavailable matching records so conflict resolution can fall back', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-missing-tree-lookup-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const trees = new WorktreeService(path.join(root, 'data'));
  const tree = await trees.create(repositoryPath, 'Missing tree lookup');
  await trees.attachTask(tree.id, 'conflicted-task');

  const records = await trees.readRecords();
  records[0].path = path.join(root, 'missing-tree');
  await trees.writeRecords(records);

  const recovered = await trees.findForTask({
    taskId: 'conflicted-task',
    treeId: tree.id,
    repositories: [{ path: records[0].path, readOnly: false }],
  });
  assert.equal(recovered, null);
});

test('conflict resolution preparation falls back to the original repository when its worktree is deleted', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-conflict-target-rebind-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const dataRoot = path.join(root, 'data');
  const trees = new WorktreeService(dataRoot);
  const tasks = new TaskService(dataRoot);
  await Promise.all([trees.initialize(), tasks.initialize()]);

  const tree = await trees.create(repositoryPath, 'Conflict target rebind');
  const task = await tasks.createTask({
    taskText: 'Resolve the greeting conflict.',
    repositories: [{ path: tree.path }],
    tree,
    autoApply: true,
  });
  const bundlePath = path.join(tasks.taskDirectory(task.taskId), 'repositories', `${task.repositories[0].id}.bundle`);
  const clonePath = path.join(root, 'chatgpt-rebind');
  await runGit(root, ['clone', bundlePath, clonePath]);
  await runGit(clonePath, ['checkout', '--detach', task.repositories[0].baseCommit]);
  await fs.writeFile(path.join(clonePath, 'hello.txt'), 'ChatGPT version\n');
  const { stdout: patchBody } = await runGit(clonePath, [
    'diff', '--binary', task.repositories[0].baseCommit, '--', '.',
  ]);
  const resultDir = path.join(tasks.taskDirectory(task.taskId), 'result');
  await fs.mkdir(resultDir, { recursive: true });
  const patchPath = path.join(resultDir, `${task.repositories[0].id}.patch`);
  await fs.writeFile(patchPath, patchBody);

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'local version\n');
  await tasks.updateTask(task.taskId, {
    state: 'conflicted',
    error: 'The result could not be applied cleanly.',
    result: {
      summary: 'The result conflicted with local changes.',
      commitMessage: 'fix(greeting): resolve concurrent changes',
      transport: 'downloaded-text-file',
      conflicts: [{
        repositoryId: task.repositories[0].id,
        repositoryName: task.repositories[0].name,
        files: [],
        error: 'The target changed before the result could be applied.',
        applyAttempted: false,
      }],
      patches: [{
        id: task.repositories[0].id,
        baseCommit: task.repositories[0].baseCommit,
        patchEncoding: 'base64',
        localPath: patchPath,
      }],
    },
  });

  await trees.remove(tree.id, true);
  const results = new ResultService(tasks);
  const prepared = await results.prepareConflictResolution(task.taskId);
  const rebound = await tasks.getTask(task.taskId);

  assert.equal(rebound.treeId, null);
  assert.equal(rebound.repositories[0].path, await fs.realpath(repositoryPath));
  assert.equal(prepared.isClean, false);
  assert.equal((await runGit(repositoryPath, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim(), 'hello.txt');
});

test('task history persists across service instances and lists newest tasks first', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-task-history-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const tasks = new TaskService(dataRoot);
  await tasks.initialize();
  await tasks.saveTask({
    taskId: 'older-task',
    taskText: 'Older saved task',
    state: 'applied',
    createdAt: '2026-08-14T12:00:00.000Z',
    repositories: [],
  });
  await tasks.saveTask({
    taskId: 'newer-task',
    taskText: 'Newer saved task',
    state: 'failed',
    createdAt: '2026-08-15T12:00:00.000Z',
    repositories: [],
  });

  const reloadedTasks = await new TaskService(dataRoot).listTasks();
  assert.deepEqual(reloadedTasks.map((task) => task.taskId), ['newer-task', 'older-task']);
  assert.equal(reloadedTasks[0].state, 'failed');
  assert.equal(reloadedTasks[1].taskText, 'Older saved task');
});

test('conflict-resolution tasks bundle the original checkout as read-only context', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-read-only-context-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const writablePath = await createRepository(path.join(root, 'writable'));
  const contextPath = await createRepository(path.join(root, 'context'));
  await fs.writeFile(path.join(contextPath, 'local.txt'), 'local context\n');
  const tasks = new TaskService(path.join(root, 'data'));
  const task = await tasks.createTask({
    taskText: 'Resolve the failed merge.',
    repositories: [{ path: writablePath }, { path: contextPath, readOnly: true }],
    tree: { id: 'tree-with-conflict', name: 'Conflict tree', repositoryPath: contextPath },
    autoApply: true,
  });
  const contextRepository = task.repositories.find((repository) => repository.readOnly);
  assert.ok(contextRepository);
  assert.equal(contextRepository.readOnly, true);
  const archive = new AdmZip(task.packagePath);
  const files = new Map(archive.getEntries().map((entry) => [entry.entryName, entry]));
  const manifest = JSON.parse(files.get('manifest.json').getData().toString('utf8'));
  assert.equal(manifest.repositories.find((repository) => repository.id === contextRepository.id).readOnly, true);
  assert.match(files.get('AGENTS.md').getData().toString('utf8'), /never edit them/i);

  await fs.writeFile(path.join(contextPath, 'after-package.txt'), 'changed after packaging\n');
  const responseText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'No resolution was required.',
    commitMessage: 'fix: reconcile merge context',
    repositories: task.repositories.map((repository) => ({
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: '',
    })),
  })}\nPATCHWORK_RESULT_END`;
  const applied = await ingestDownloadedText(new ResultService(tasks), tasks, task, responseText);
  assert.equal(applied.state, 'applied');
  assert.equal(await fs.readFile(path.join(contextPath, 'after-package.txt'), 'utf8'), 'changed after packaging\n');
});

test('a downloaded plain-text ChatGPT result validates and applies automatically', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-text-result-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [repository], autoApply: true,
  });

  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'plain text result\n');
  const { stdout: patchBody } = await runGit(repositoryPath, ['diff', '--binary', task.repositories[0].baseCommit, '--', '.']);
  await runGit(repositoryPath, ['restore', 'hello.txt']);
  const responseText = `Implementation complete.\nPATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Changed the greeting through the downloaded result file.',
    commitMessage: 'fix(greeting): update the greeting from the downloaded result',
    repositories: [{
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: Buffer.from(patchBody).toString('base64'),
    }],
  })}\nPATCHWORK_RESULT_END`;
  assert.equal(parsePlainTextResult(responseText).taskId, task.taskId);

  const results = new ResultService(tasks);
  const current = await ingestDownloadedText(results, tasks, task, responseText);
  assert.equal(current.state, 'applied');
  assert.equal(current.result.transport, 'plain-text-base64');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'plain text result\n');
});

test('plain-text task results require a valid Conventional Commit message in the payload', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-required-commit-message-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();
  const repository = (await tasks.inspectRepositories([repositoryPath]))[0];
  const task = await tasks.createTask({
    taskText: 'Change the greeting.', repositories: [repository], autoApply: false,
  });

  const responseText = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2,
    transport: 'plain-text-base64',
    taskId: task.taskId,
    status: 'completed',
    summary: 'Updated the greeting.',
    repositories: [{
      id: repository.id,
      baseCommit: repository.baseCommit,
      patchEncoding: 'base64',
      patch: '',
    }],
  })}\nPATCHWORK_RESULT_END`;

  await assert.rejects(
    ingestDownloadedText(new ResultService(tasks), tasks, task, responseText),
    /did not provide a commit message/i,
  );
});

test('task packages include chosen branches without moving their checkout or including unselected refs', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-task-branches-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  const history = await createDivergentHistory(repositoryPath);
  await runGit(repositoryPath, ['branch', 'feature/hidden', history.featureCommit]);
  const tasks = new TaskService(path.join(root, 'data'));
  await tasks.initialize();

  const task = await tasks.createTask({
    taskText: 'Compare the two selected branches.',
    repositories: [{ path: repositoryPath }],
    branchSelections: [{ path: repositoryPath, refs: ['refs/heads/feature/history-only'] }],
  });
  const archive = new AdmZip(task.packagePath);
  const repository = JSON.parse(archive.readAsText('manifest.json')).repositories[0];
  assert.equal(repository.baseCommit, history.mainCommit);
  assert.deepEqual(task.repositories[0].includedBranches.map((branch) => branch.name),
    ['main', 'feature/history-only']);
  assert.deepEqual(repository.includedBranches.map((branch) => branch.ref),
    ['refs/heads/main', 'refs/heads/feature/history-only']);
  assert.match(archive.readAsText('AGENTS.md'), /includedBranches/);
  const bundlePath = path.join(root, 'task-branches.bundle');
  await fs.writeFile(bundlePath, archive.getEntry(repository.bundleFile).getData());
  const { stdout: heads } = await runGit(root, ['bundle', 'list-heads', bundlePath]);
  assert.match(heads, /refs\/heads\/feature\/history-only/);
  assert.doesNotMatch(heads, /feature\/hidden/);
  assert.equal((await runGit(repositoryPath, ['rev-parse', 'HEAD'])).stdout.trim(), history.mainCommit);

  const defaultTask = await tasks.createTask({
    taskText: 'Only the checkout.', repositories: [{ path: repositoryPath }],
  });
  const defaultArchive = new AdmZip(defaultTask.packagePath);
  const defaultEntry = JSON.parse(defaultArchive.readAsText('manifest.json')).repositories[0];
  assert.deepEqual(defaultEntry.includedBranches.map((branch) => branch.ref), ['refs/heads/main']);
  const defaultBundle = path.join(root, 'task-default.bundle');
  await fs.writeFile(defaultBundle, defaultArchive.getEntry(defaultEntry.bundleFile).getData());
  const { stdout: defaultHeads } = await runGit(root, ['bundle', 'list-heads', defaultBundle]);
  assert.doesNotMatch(defaultHeads, /feature\/history-only|feature\/hidden/);
});

test('standalone import applies a result without a task record or matching source base', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-import-no-task-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = await createRepository(root);
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'standalone result\n');
  const patch = (await runGit(repositoryPath, ['diff', '--binary', 'HEAD', '--', 'hello.txt'])).stdout;
  await fs.writeFile(path.join(repositoryPath, 'hello.txt'), 'hello\n');
  await fs.writeFile(path.join(repositoryPath, 'unrelated.txt'), 'staged user work\n');
  await runGit(repositoryPath, ['add', 'unrelated.txt']);
  const beforeHead = (await runGit(repositoryPath, ['rev-parse', 'HEAD'])).stdout.trim();
  const encodeResult = (items) => `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2, transport: 'plain-text-base64',
    taskId: 'no-longer-present', status: 'completed', summary: 'Standalone change',
    commitMessage: 'feat(import): apply returned patch', repositories: items,
  })}\nPATCHWORK_RESULT_END`;
  const text = encodeResult([{ id: 'source-repo-unknown', baseCommit: 'not-available',
    patchEncoding: 'base64', patch: Buffer.from(patch).toString('base64') }]);
  const service = new ResultService(null);
  const preview = service.inspectStandalone(text);
  assert.equal(preview.repositories[0].changed, true);
  assert.equal(preview.repositories[0].baseCommit, 'not-available');
  const applied = await service.applyStandalone(text,
    [{ id: 'source-repo-unknown', path: repositoryPath }]);
  assert.equal(applied.repositories[0].applyMode, 'direct');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'hello.txt'), 'utf8'), 'standalone result\n');
  assert.equal((await runGit(repositoryPath, ['rev-parse', 'HEAD'])).stdout.trim(), beforeHead);
  assert.match((await runGit(repositoryPath, ['diff', '--cached', '--name-only'])).stdout, /unrelated\.txt/);
  const repeated = await service.applyStandalone(text,
    [{ id: 'source-repo-unknown', path: repositoryPath }]);
  assert.equal(repeated.repositories[0].applyMode, 'already-applied');
  assert.equal(await fs.readFile(path.join(repositoryPath, 'unrelated.txt'), 'utf8'), 'staged user work\n');
  await assert.rejects(service.applyStandalone(text, []), /Choose a local repository/);
});

test('standalone import preserves every target and original patch when a three-way merge conflicts', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-import-conflict-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = await createRepository(root);
  const second = await createRepository(path.join(root, 'other'));
  await fs.writeFile(path.join(first, 'hello.txt'), 'first imported change\n');
  const firstPatch = (await runGit(first, ['diff', '--binary', 'HEAD', '--', 'hello.txt'])).stdout;
  await fs.writeFile(path.join(first, 'hello.txt'), 'hello\n');
  await fs.writeFile(path.join(second, 'hello.txt'), 'incoming change\n');
  const secondPatch = (await runGit(second, ['diff', '--binary', 'HEAD', '--', 'hello.txt'])).stdout;
  await fs.writeFile(path.join(second, 'hello.txt'), 'existing local work\n');
  const text = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2, transport: 'plain-text-base64', taskId: 'missing-original-task',
    status: 'completed', summary: 'Apply two changes',
    commitMessage: 'fix(import): preserve source patches for recovery',
    repositories: [
      { id: 'source-one', baseCommit: 'unavailable', patchEncoding: 'base64', patch: Buffer.from(firstPatch).toString('base64') },
      { id: 'source-two', baseCommit: 'unavailable', patchEncoding: 'base64', patch: Buffer.from(secondPatch).toString('base64') },
    ],
  })}\nPATCHWORK_RESULT_END`;
  const tasks = new TaskService(path.join(root, 'data'));
  const service = new ResultService(tasks);
  const result = await service.applyStandalone(text, [
    { id: 'source-one', path: first }, { id: 'source-two', path: second },
  ]);
  assert.equal(result.status, 'conflicted');
  assert.equal(result.repositories.length, 0, 'no target was applied before the conflict');
  assert.equal(result.conflictTask.state, 'conflicted');
  assert.equal(result.conflictTask.standaloneImport, true);
  assert.equal(result.conflictTask.result.patches.length, 2);
  assert.equal(result.conflictTask.result.conflicts.length, 1);
  assert.equal(result.conflictTask.result.conflicts[0].repositoryId,
    result.conflictTask.result.patches.find((patch) => patch.sourceRepositoryId === 'source-two').id);
  assert.equal(await fs.readFile(path.join(first, 'hello.txt'), 'utf8'), 'hello\n');
  assert.equal(await fs.readFile(path.join(second, 'hello.txt'), 'utf8'), 'existing local work\n');
  for (const [sourceId, sourcePatch] of [['source-one', firstPatch], ['source-two', secondPatch]]) {
    const saved = result.conflictTask.result.patches.find((patch) => patch.sourceRepositoryId === sourceId);
    assert.ok(saved);
    assert.equal(await fs.readFile(saved.localPath, 'utf8'), sourcePatch);
  }
  assert.equal((await tasks.getTask(result.conflictTask.taskId)).state, 'conflicted');
});

test('standalone result import rejects invalid mappings and preflights all repositories before applying', async (context) => {
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'patchwork-import-preflight-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = await createRepository(root);
  const second = await createRepository(path.join(root, 'other'));
  await fs.writeFile(path.join(first, 'hello.txt'), 'new first\n');
  const valid = (await runGit(first, ['diff', '--binary', 'HEAD', '--', 'hello.txt'])).stdout;
  await fs.writeFile(path.join(first, 'hello.txt'), 'hello\n');
  const invalid = valid.replace('-hello\n+new first\n', '-different old content\n+new second\n');
  const text = `PATCHWORK_RESULT_V1\n${JSON.stringify({
    schemaVersion: 2, transport: 'plain-text-base64', taskId: 'lost-task',
    status: 'completed', commitMessage: 'fix(import): change two repositories',
    repositories: [
      { id: 'one', baseCommit: 'absent', patchEncoding: 'base64', patch: Buffer.from(valid).toString('base64') },
      { id: 'two', baseCommit: 'absent', patchEncoding: 'base64', patch: Buffer.from(invalid).toString('base64') },
    ],
  })}\nPATCHWORK_RESULT_END`;
  const service = new ResultService(null);
  await assert.rejects(service.applyStandalone(text, [{ id: 'one', path: first }, { id: 'two', path: first }]),
    /different repository/);
  await assert.rejects(service.applyStandalone(text, [{ id: 'one', path: first }, { id: 'two', path: second }]),
    /Cannot safely apply/);
  assert.equal(await fs.readFile(path.join(first, 'hello.txt'), 'utf8'), 'hello\n');
  assert.equal(await fs.readFile(path.join(second, 'hello.txt'), 'utf8'), 'hello\n');
  const duplicate = text.replace('"id":"two"', '"id":"one"');
  assert.throws(() => service.inspectStandalone(duplicate), /duplicate repository ids/);
});
