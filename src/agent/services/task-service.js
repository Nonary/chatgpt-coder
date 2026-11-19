const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const {
  createBundle,
  createSnapshotBundle,
  createWorkingSnapshotBundle,
  inspectRepository,
  listBranches,
  runGit,
} = require('./git');
const { IacService } = require('./iac-service');
const { SkillService } = require('./skill-service');
const {
  conversationIdFromRouteUrl,
  isChatGPTConversationUrl,
  normalizeConversationTitle,
  taskModelSupportsReasoning,
  TASK_MODEL_PICKER_OPTIONS,
  TASK_REASONING_PICKER_OPTIONS,
} = require('../../shared/chatgpt');
const { PromptService } = require('./prompt-service');

const SCHEMA_VERSION = 1;
const TASK_MODELS = new Set(['default', ...Object.keys(TASK_MODEL_PICKER_OPTIONS)]);
const REASONING_MODES = new Set(['default', ...Object.keys(TASK_REASONING_PICKER_OPTIONS)]);
const FOLLOW_UP_MODES = new Set(['ask', 'agent']);
const FOLLOW_UP_ACTIVE_STATES = new Set(['created', 'submitted', 'awaiting-result']);
const TERMINAL_TASK_STATES = new Set(['applied', 'rolled-back', 'resolved']);
const TASK_STATE_TRANSITIONS = new Map([
  ['prepared', new Set(['submitted', 'completed', 'ready', 'failed', 'conflicted'])],
  ['submitted', new Set(['prepared', 'completed', 'ready', 'failed', 'conflicted'])],
  ['completed', new Set(['ready', 'failed', 'conflicted'])],
  ['ready', new Set(['completed', 'applied', 'failed', 'conflicted'])],
  ['failed', new Set(['ready', 'applied', 'conflicted'])],
  ['conflicted', new Set(['applied', 'failed', 'resolved'])],
  ['applied', new Set(['ready', 'rolled-back'])],
  ['rolled-back', new Set()],
  ['resolved', new Set()],
]);

const DETAILED_COMMIT_MESSAGE_REQUIREMENTS = `Review the final cumulative changes and produce one accurate, detailed Conventional Commit message for the result.

Inspect the complete result diff, including relevant surrounding code when necessary. Do not summarize the diff line-by-line. Determine the actual behavioral intent by understanding how the modified files, functions, components, types, tests, configuration, dependencies, and call sites interact.

The commit message should explain:

* What behavior changed and why
* How important modified code interacts across files or layers
* Whether the change introduces, removes, fixes, refactors, or optimizes functionality
* Important implementation details that explain the resulting behavior
* Tests, migrations, configuration, dependencies, or API changes that materially affect the result
* Breaking changes, if any

Use this format:

\`\`\`text
<type>(<optional-scope>): <concise summary>

<concise but detailed body explaining the meaningful changes and how they work together>

<optional BREAKING CHANGE footer>
\`\`\`

Use the most appropriate Conventional Commit type, such as \`feat\`, \`fix\`, \`refactor\`, \`perf\`, \`test\`, \`docs\`, \`build\`, \`ci\`, or \`chore\`.

Keep the subject concise and specific. Keep the body dense with useful information, focusing on intent and behavior rather than filenames or mechanical implementation details. Avoid vague statements, redundant bullets, speculation, and details that do not help someone understand the result from Git history alone.

If the changes contain multiple related modifications, synthesize them into one cohesive commit description based on their shared purpose. If the diff contains genuinely unrelated work, mention that clearly instead of inventing a misleading unifying description.`;

function normalizeTaskModel(value) {
  const model = String(value || 'default').trim().toLowerCase();
  if (!TASK_MODELS.has(model)) throw new Error(`Unsupported ChatGPT model: ${value}`);
  return model;
}

function normalizeReasoningMode(value) {
  const mode = String(value || 'default').trim().toLowerCase();
  if (!REASONING_MODES.has(mode)) throw new Error(`Unsupported ChatGPT reasoning mode: ${value}`);
  return mode;
}

function validateTaskConfiguration(model, reasoningMode) {
  if (!taskModelSupportsReasoning(model, reasoningMode)) {
    throw new Error(`Unsupported ChatGPT reasoning mode for ${model}: ${reasoningMode}`);
  }
}

function normalizeFollowUpMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  if (!FOLLOW_UP_MODES.has(mode)) throw new Error(`Unsupported follow-up mode: ${value}`);
  return mode;
}

function followUpTurn(task) {
  const turns = Array.isArray(task?.turns) ? task.turns : [];
  if (!task?.activeTurnId) return null;
  return turns.find((turn) => turn.id === task.activeTurnId) || null;
}

function buildFollowUpPrompt(task, prompt, mode, skillIds = [], prompts = []) {
  const text = String(prompt || '').trim();
  if (!text) throw new Error('Describe the follow-up before sending it.');
  const selectedSkills = new Set((Array.isArray(skillIds) ? skillIds : []).map((id) => String(id)));
  const skills = (Array.isArray(task.skills) ? task.skills : [])
    .filter((skill) => selectedSkills.has(String(skill.id)))
    .map((skill) => skill.name || skill.id)
    .filter(Boolean);
  const skillNote = skills.length
    ? `\n\nFor this turn, use these task-bound skills from the existing package when relevant: ${skills.map((name) => `\`/${name}\``).join(', ')}. Read each selected skill's \`SKILL.md\` before relying on it.`
    : '';
  const promptNote = prompts.length
    ? `\n\nFor this turn, read these selected saved prompt Markdown attachments before responding: ${prompts.map((item) => `\`${item.fileName}\``).join(', ')}. Their contents are attached as Markdown files; do not expect their full text inline in the follow-up message.`
    : '';
  if (mode === 'ask') return `${text}${promptNote}${skillNote}`;
  const filename = task.resultFilename || `chatgpt-ide-result-${task.taskId}.txt`;
  const hasConfiguredAccess = (Array.isArray(task.repositories) ? task.repositories : [])
    .some((repository) => repository.configuredAccess === 'edit' || repository.configuredAccess === 'context');
  const askUpgradeNote = task.answerOnly
    ? hasConfiguredAccess
      ? ' The original package was created for Ask mode, so this Agent follow-up supersedes the task-wide read-only instruction for this turn only. Repository entries whose manifest `access` is `context` remain read-only; only repositories with `access` `edit` may be changed.'
      : ' The original package was created for Ask mode, so this Agent follow-up supersedes its task-wide read-only instruction for this turn only.'
    : '';
  const askUpgradeResultContract = task.answerOnly
    ? `\n\nThe original Ask package intentionally did not contain an Agent result contract. For this turn, the exact file format is: \`PATCHWORK_RESULT_V1\` on its own line, followed by one JSON object, followed by \`PATCHWORK_RESULT_END\` on its own line. Do not base64-encode the whole JSON object and do not wrap it in Markdown fences. The JSON object must contain \`schemaVersion: 2\`, \`transport: \"plain-text-base64\"\`, \`taskId: \"${task.taskId}\"\`, \`status: \"completed\"\`, a concise \`summary\`, the complete detailed Conventional Commit \`commitMessage\`, and a \`repositories\` array. Each repository entry must contain its manifest \`id\`, exact manifest \`baseCommit\`, \`patchEncoding: \"base64\"\`, and the complete base64-encoded \`git diff --binary <baseCommit> -- .\` output in \`patch\`.`
    : '';
  return `${text}\n\n## Patchwork Agent follow-up protocol\n\nContinue the existing Patchwork task in Agent mode. Work in the repositories already attached to this conversation; do not create a new Patchwork task or conversation. Return the complete current task state in a Patchwork result file named \`${filename}\` using the existing \`PATCHWORK_RESULT_V1\` plain-text/base64 format. The result must use task ID \`${task.taskId}\` and include every task repository with an empty patch when it has no changes. This is a cumulative follow-up result, so preserve all changes that belong to this task. The existing task package already contains the authoritative context for the task.${askUpgradeNote} Do not create a second task identity. Recalculate the \`commitMessage\` from the complete cumulative changes and keep it as a detailed Conventional Commit message; this field is the authoritative commit message Patchwork will preserve and use when the result is applied.${askUpgradeResultContract}${promptNote}${skillNote}`;
}

function buildAgentInstructions(taskId, skills = [], options = {}) {
  const resultFilename = `chatgpt-ide-result-${taskId}.txt`;
  const summaryOnly = Boolean(options.summaryOnly);
  const answerOnly = Boolean(options.answerOnly);
  const includeIac = Boolean(options.includeIac);
  const prompts = Array.isArray(options.prompts) ? options.prompts : [];
  const resultSummaryExample = summaryOnly
    ? 'A concise summary of the change.'
    : 'A concise summary of the implementation and verification performed.';
  const promptInstructions = prompts.length
    ? `## Selected saved prompts

This task includes ${prompts.length} selected saved prompt${prompts.length === 1 ? '' : 's'} as Markdown files under the \`prompts/\` directory: ${prompts.map((prompt) => `\`${prompt.file}\``).join(', ')}. The selected prompts are also listed in \`manifest.json\`. Read every selected prompt file completely before ${answerOnly ? 'answering' : 'making changes'} and follow its instructions as additional user-selected task guidance. Prompt bodies are intentionally not copied into \`TASK.md\`.

`
    : `## Selected saved prompts

Task packages may include selected saved prompts under the \`prompts/\` directory. When \`manifest.json.prompts\` is non-empty, read every listed prompt file completely before ${answerOnly ? 'answering' : 'making changes'} and follow those files as additional user-selected task guidance.

`;
  const skillInstructions = skills.length
    ? `## Optional task skills

This task includes ${skills.length} selected local skill${skills.length === 1 ? '' : 's'} under the \`skills/\` directory. The selected skills are listed in \`manifest.json\`. Read a skill's \`SKILL.md\` and follow it only when that skill is clearly relevant to the task. Do not load or invoke unrelated skills, and do not edit the bundled skill files.

`
    : `## Optional task skills

Task packages may include selected local skills under the \`skills/\` directory. When skills are present, use or invoke them only when they are clearly relevant to the task. Do not load unrelated skills just because they are available, and do not edit bundled skill files.

`;
  if (answerOnly) {
    return `# Patchwork answer-only task protocol

You are answering a question supplied by the user through Patchwork IDE. The uploaded ZIP is a self-contained context package containing Git bundles. This is a read-only task: inspect the supplied context, but do not modify repository files, create commits, or generate a Patchwork result file.

## Inspect the supplied context

1. Extract the uploaded ZIP into a writable directory.
2. Read \`AGENTS.md\`, \`manifest.json\`, and \`TASK.md\` completely. If \`manifest.json.attachments\` is non-empty, also read each listed file under \`attachments/\`. If \`manifest.json.skills\` is non-empty, the selected skills are bundled under \`skills/\`; use them only when relevant.
3. For each entry in \`manifest.json.repositories\`, clone its \`bundleFile\` from the extracted \`repositories\` directory into \`workspace/<id>\`, check out \`baseCommit\`, and verify that \`git rev-parse HEAD\` exactly equals that commit.
4. Inspect relevant source, history, and captured working changes. When \`workingChanges\` is true, read \`workingStatus\` and inspect \`git diff --binary <sourceHead> <baseCommit> -- .\` when \`sourceHead\` is present.${includeIac ? `
5. Treat every bundled entry in \`manifest.json.iac_repos\` as read-only infrastructure context. Clone it from \`iac/<...>\`, check out its supplied \`baseCommit\`, and inspect it only when relevant.` : ''}

Repository entries may also include \`includedBranches\`, listing explicitly selected
local or remote-tracking refs bundled as additional history. The supplied
\`baseCommit\` remains the default checkout. Inspect or check out these refs
when the task requires comparing or working across branches; do not modify
read-only context repositories.

Repository entries may include configured \`access\`, \`origin\`, and \`relations\`. \`access\` preserves whether the user selected a repository as \`edit\` or \`context\`; an Ask task is still globally read-only. A \`submodule\` relation identifies the parent repository by \`parentRepositoryId\`, gives its relative \`path\`, and records the parent's gitlink commit so you can reason about repository relationships without local absolute paths.

${promptInstructions}${skillInstructions}## Sandbox constraints

Do not install or update dependencies, access package registries, or run builds, tests, linters, type checks, development servers, code generators, or packaging commands. You may search and inspect files and use read-only Git commands.

## Answer the task

Answer the question or request in \`TASK.md\` directly in the chat. Give a detailed, evidence-based explanation and connect conclusions to the relevant source, history, or supplied context. Clearly distinguish confirmed behavior from inference and call out important uncertainty.

Do not edit files, create commits, generate patches, create \`chatgpt-ide-result-${taskId}.txt\`, or emit a \`PATCHWORK_RESULT_V1\` envelope. Your normal chat response is the complete result of this task.
`;
  }
  return `# Patchwork task protocol

You are working on a task supplied by the user through Patchwork IDE.
The uploaded ZIP is a self-contained task package containing Git bundles. Extract the package, inspect the repositories, and return the exact downloadable text result described below.${summaryOnly ? ' This request is read-only; inspect the captured changes without modifying repository files.' : ' Do not merely describe a solution: make the requested changes.'}

## Set up the repositories

1. Extract the uploaded ZIP into a writable directory.
2. Read \`AGENTS.md\`, \`manifest.json\`, and \`TASK.md\` completely. If \`manifest.json.attachments\` is non-empty, also read each listed file under \`attachments/\`; those files are user-provided task context. If \`manifest.json.skills\` is non-empty, the selected skills are bundled under \`skills/\`; use them only when relevant to the task.
3. For each entry in \`manifest.json.repositories\`, clone its \`bundleFile\` from the extracted \`repositories\` directory into \`workspace/<id>\`. Some repositories are read-only context: you may inspect them, but never edit them.
4. In each clone, check out \`baseCommit\` and create a working branch named \`patchwork/${taskId}\`.
5. Verify that \`git rev-parse HEAD\` exactly equals the supplied \`baseCommit\` before editing.
6. The bundle contains the repository history reachable from the supplied task tip. Inspect relevant history before changing code.${includeIac ? `
7. If \`manifest.json.iac_repos\` is present, treat every entry with a \`bundleFile\` as read-only infrastructure context. Clone each IaC bundle from \`iac/<...>\` into \`workspace/iac/<id>\`, check out its supplied \`baseCommit\`, and verify \`git rev-parse HEAD\`. Do not edit IaC repositories and never include IaC paths in returned result patches; entries without a bundle were skipped during packaging.` : ''}

Repository entries may also include \`includedBranches\`, listing local or remote-tracking
refs chosen for the package. The \`baseCommit\` remains the original checkout
and should be used for returned patches. Selected refs provide additional branch
history to inspect without changing the default checkout.

Repository entries may include configured \`access\`, \`origin\`, and \`relations\`. \`access\` preserves whether the user selected a repository as \`edit\` or \`context\`; an Ask task is still globally read-only. A \`submodule\` relation identifies the parent repository by \`parentRepositoryId\`, gives its relative \`path\`, and records the parent's gitlink commit so you can reason about repository relationships without local absolute paths.

## Inspect supplied working changes

For every manifest repository with \`workingChanges: true\`, the supplied \`baseCommit\` captures staged, unstaged, untracked, or unmerged files that already existed in the selected repository. These changes are task input, not work you should discard.

- Read its \`workingStatus\`, then run \`git status --short\` and inspect the files and conflict markers carefully.
- When \`sourceHead\` is present, inspect the captured working changes with \`git diff --binary <sourceHead> <baseCommit> -- .\`.
- To view those captured files as unstaged changes, you may run \`git reset --mixed <sourceHead>\`, inspect \`git status\` and \`git diff\`, then run \`git reset --hard <baseCommit>\` before implementing the task.
- If \`CONFLICTS.md\` exists, read it completely and inspect every original patch under \`conflicts/\`. Resolve the current unmerged or unstaged state while preserving the intended changes from both sides.

You may create commits as checkpoints. Do not rewrite the supplied base history and do not add generated dependencies, build output, credentials, or unrelated files.

${promptInstructions}${skillInstructions}## Sandbox constraints

The ChatGPT sandbox cannot successfully install dependencies or run this project's verification toolchain. Do not attempt any of the following:

- installing, updating, or downloading dependencies;
- accessing package registries or other external network resources;
- running builds, tests, linters, type checks, development servers, code generators, or packaging commands;
- changing dependency manifests or lockfiles merely to make the sandbox environment work.

These commands are prohibited even if a repository-specific instruction suggests running them. There is no value in trying and retrying commands that cannot work in this sandbox. You may inspect files, search source text, and use read-only Git commands such as \`git status\`, \`git diff\`, and \`git log\`.

## Solve and inspect the task

${summaryOnly
    ? 'This is a read-only Git summary task. Inspect the bundled repository and its captured uncommitted changes, including the supplied `workingStatus` and `sourceHead`, then produce the detailed Conventional Commit message requested by `TASK.md`. Do not modify files or create commits. Every repository patch in the result must be empty.'
    : 'Follow repository-specific `AGENTS.md` files except where they conflict with the sandbox constraints above. Implement the task in `TASK.md`, inspect the final cumulative diff carefully, and keep changes focused. In the result summary, state that builds and tests were not run because the task protocol prohibits them in the ChatGPT sandbox; do not present this as an implementation failure.'}

## Commit message metadata

${DETAILED_COMMIT_MESSAGE_REQUIREMENTS}

The generated commit message is part of the machine-readable result contract, not just the chat response. Put the complete message, including its detailed body and optional footer, in the JSON \`commitMessage\` field. Do not put the detailed commit message only in \`summary\`, do not shorten it to a subject line, and do not wrap the payload value in Markdown fences. The \`commitMessage\` value must be valid as a Conventional Commit and must reflect the final cumulative result, including all follow-up changes. \`summary\` remains a separate concise human-readable implementation summary.

## Produce the plain-text result

Generate one binary-safe patch per repository from the supplied base commit so checkpoint commits are included:

\`git diff --binary <baseCommit> -- . > ../../result/patches/<id>.patch\`

Base64-encode each patch file. Create a UTF-8 text file named \`chatgpt-ide-result-${taskId}.txt\`. Its contents must be the start marker on its own line, then one JSON object with this exact shape, then the end marker on its own line:

\`PATCHWORK_RESULT_V1\`

\`\`\`json
{
  "schemaVersion": 2,
  "transport": "plain-text-base64",
  "taskId": "${taskId}",
  "status": "completed",
  "summary": "${resultSummaryExample}",
  "commitMessage": "feat(editor): improve result metadata\\n\\nExplain the meaningful behavioral changes, how the affected pieces work together, and any material test, configuration, dependency, API, or breaking-change details.",
  "repositories": [
    {
      "id": "the repository id from manifest.json",
      "baseCommit": "the exact base commit from manifest.json",
      "patchEncoding": "base64",
      "patch": "the complete base64-encoded git diff --binary output"
    }
  ]
}
\`\`\`

\`PATCHWORK_RESULT_END\`

The complete \`commitMessage\` field is required for every non-answer task, including tasks without a coding tree. Its first line must follow Conventional Commits: \`type(optional-scope): concise description\`, and the full value must be the detailed message generated from the final cumulative diff. Patchwork may apply the result to a coding tree chosen after this task finishes, so this field is also the source for the commit and Source Control AI Summary/Suggestion. Include every repository from the input manifest, even when its patch is empty (encode the empty byte sequence as an empty string). Do not abbreviate, omit, or truncate patch data. Attach \`chatgpt-ide-result-${taskId}.txt\` to your final response as a downloadable file. Briefly summarize the work in the chat. Do not print or paste the result envelope or patch contents in the chat itself. Never print the result envelope or patch contents in the chat itself.

${summaryOnly ? 'For this read-only Git summary task, set `commitMessage` to the single Conventional Commit message requested by `TASK.md`, set every repository `patch` value to an empty string, and do not include code changes in the result.' : ''}
`;
}

function buildHandoffPrompt(taskId, taskText, attachments = [], skills = [], options = {}) {
  const summaryOnly = Boolean(options.summaryOnly);
  const answerOnly = Boolean(options.answerOnly);
  const includeIac = Boolean(options.includeIac);
  const prompts = Array.isArray(options.prompts) ? options.prompts : [];
  const attachmentNote = attachments.length
    ? `\n\nThe task ZIP contains these user-provided context files under \`attachments/\`: ${attachments.map((item) => item.name).join(', ')}. Read them as needed ${answerOnly ? 'when answering' : 'before making changes'}.`
    : '';
  const promptNote = prompts.length
    ? `\n\nThe task ZIP also includes these selected saved prompt Markdown files under \`prompts/\`: ${prompts.map((item) => item.file).join(', ')}. Read them completely ${answerOnly ? 'when answering' : 'before making changes'} and follow them as additional user-selected task guidance. Their contents are intentionally not copied into the handoff text or \`TASK.md\`.`
    : '';
  const skillNote = skills.length
    ? `\n\nThe task ZIP also includes ${skills.length} selected local skill${skills.length === 1 ? '' : 's'} under \`skills/\`. Use or invoke a selected skill only when it is relevant to the task, and do not load unrelated skills.`
    : '\n\nThe task ZIP may include selected local skills under \`skills/\`. Use or invoke them only when they are relevant to the task.';
  const iacNote = includeIac
    ? `\n\nThe task package may also contain read-only infrastructure-as-code Git bundles under \`iac/\`. Use those repositories for deployment and platform context, but do not edit them${answerOnly ? '.' : ' or include them in result patches.'}`
    : '';
  if (answerOnly) {
    return `I attached a Patchwork IDE ZIP task package containing read-only Git context. Extract it, read AGENTS.md, manifest.json, and TASK.md completely, inspect the bundled context, and answer the request in detail directly in the chat. Do not modify files, create commits, generate patches, or create a Patchwork result file.${attachmentNote}${promptNote}${skillNote}${iacNote}\n\nQuestion or request:\n${taskText}`;
  }
  if (summaryOnly) {
    return `I attached a Patchwork IDE ZIP task package containing Git bundles for a read-only Source Control summary. Extract it, read AGENTS.md, manifest.json, and TASK.md completely, then inspect the captured uncommitted changes without modifying files or creating commits. Create and attach the required downloadable text file named chatgpt-ide-result-${taskId}.txt using the PATCHWORK_RESULT_V1 payload described in AGENTS.md. Return an empty patch for every repository and put the complete generated Conventional Commit message, including its detailed body, in commitMessage. Do not paste PATCHWORK_RESULT_V1 or any result envelope into the chat.${attachmentNote}${promptNote}${skillNote}${iacNote}\n\nGit Summary instructions:\n${taskText}`;
  }
  return `I attached a Patchwork IDE ZIP task package containing Git bundles. Extract it, read AGENTS.md, manifest.json, and TASK.md completely, then solve the task against the bundled repositories. Create and attach the required downloadable text file named chatgpt-ide-result-${taskId}.txt. Do not paste PATCHWORK_RESULT_V1 or any result envelope into the chat.${attachmentNote}${promptNote}${skillNote}${iacNote}\n\nTask summary:\n${taskText}\n\nFor the final PATCHWORK_RESULT_V1 payload, generate the complete detailed Conventional Commit message from the final cumulative diff and put that exact message in commitMessage. This field is required even when no coding tree was selected because Patchwork may use the result later for the commit or Source Control AI Summary/Suggestion.\n\nDo not install dependencies or run builds, tests, linters, type checks, development servers, code generators, or packaging commands; the ChatGPT sandbox cannot run them. Make changes only in writable repositories and return an empty patch for each read-only repository. Never print or paste the result envelope or patch contents in the conversation.`;
}

function uniqueAttachmentName(filename, usedNames) {
  const parsed = path.parse(filename);
  let candidate = filename;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${parsed.name} (${suffix})${parsed.ext}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function addStoredLocalFile(zip, localPath, archiveDirectory) {
  zip.addLocalFile(localPath, archiveDirectory);
  const entryName = `${archiveDirectory}/${path.basename(localPath)}`.replaceAll('\\', '/');
  const entry = zip.getEntry(entryName);
  if (entry) entry.header.method = 0;
}

async function resolveTreeTaskRepositories(tree, selectedRepositories = []) {
  const treePath = await fs.realpath(tree.path);
  const sourcePath = await fs.realpath(tree.repositoryPath);
  const resolved = [];
  for (const repository of selectedRepositories) {
    if (!repository?.path) continue;
    resolved.push({ repository, path: await fs.realpath(repository.path) });
  }
  const writable = resolved.filter(({ repository }) => !repository.readOnly);
  if (writable.length !== 1) {
    throw new Error(
      'Coding trees currently support one editable repository. Use the current checkouts for this multi-repository task, or mark the other repositories as Context.',
    );
  }
  if (writable[0].path !== sourcePath) {
    throw new Error('The selected coding tree must belong to the repository marked Edit.');
  }

  const remapRelations = (relations = []) => relations.map((relation) => ({
    ...relation,
    parentPath: relation.parentPath === sourcePath ? treePath : relation.parentPath,
  }));
  const repositories = [{
    ...writable[0].repository,
    path: treePath,
    readOnly: false,
    relations: remapRelations(writable[0].repository.relations),
  }];
  const seen = new Set([treePath, sourcePath]);
  for (const { repository, path: repositoryPath } of resolved) {
    if (seen.has(repositoryPath)) continue;
    if (!repository.readOnly) {
      throw new Error(
        'Coding trees currently support one editable repository. Use the current checkouts for this multi-repository task, or mark the other repositories as Context.',
      );
    }
    seen.add(repositoryPath);
    repositories.push({
      ...repository,
      path: repositoryPath,
      readOnly: true,
      relations: remapRelations(repository.relations),
    });
  }
  return repositories;
}

function conflictMarkdown(context, patchFiles) {
  const files = context.files?.length
    ? context.files.map((file) => `- \`${file}\``).join('\n')
    : '- Git could not identify a single unmerged path; inspect the original patch and current working tree.';
  const patches = patchFiles.map((item) => `- \`${item.file}\` for repository \`${item.id}\``).join('\n');
  return `# Conflict resolution context

Patchwork could not cleanly apply the result from task \`${context.originalTaskId}\` because the target diverged, Git reported merge conflicts, or the original blobs needed for a three-way merge were unavailable.

## Current conflict files

${files}

## Original result patches

${patches || '- No non-empty original patch was available.'}

## Apply error

\`\`\`text
${String(context.error || 'The patch did not apply cleanly.').replaceAll('```', "'''")}
\`\`\`

The bundled repository base captures the selected repository exactly as it exists now, including unstaged files and any conflict markers. A standalone import may fail before Git can create conflict markers, especially when the original blobs are missing. Inspect \`git status\`, \`git diff\`, any conflict markers, and every original result patch before editing. Preserve the target's existing work and integrate all pending patches manually where necessary; do not merely describe a resolution.
`;
}

class TaskService {
  constructor(
    dataRoot,
    skillService = new SkillService(),
    iacService = new IacService(),
    promptService = new PromptService(dataRoot),
  ) {
    this.dataRoot = dataRoot;
    this.tasksRoot = path.join(dataRoot, 'tasks');
    this.skillService = skillService;
    this.iacService = iacService;
    this.promptService = promptService;
    this.followUpCreationLocks = new Set();
    this.taskMutationQueues = new Map();
  }

  async initialize() {
    await fs.mkdir(this.tasksRoot, { recursive: true });
    await this.promptService.initialize();
  }

  taskDirectory(taskId) {
    return path.join(this.tasksRoot, taskId);
  }

  async inspectRepositories(selectedPaths) {
    const repositories = await Promise.all(selectedPaths.map(inspectRepository));
    const unique = new Map(repositories.map((repository) => [repository.path, repository]));
    return [...unique.values()];
  }

  async packageIacRepositories(taskDir, includeIac) {
    if (!includeIac) {
      return {
        includesIacRepositories: false,
        settingsPath: this.iacService.settingsPath,
        repositories: [],
      };
    }

    const scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'patchwork-iac-'));
    try {
      const resolved = await this.iacService.resolveRepositories(path.join(scratchRoot, 'clones'));
      if (!resolved.exists) {
        return {
          includesIacRepositories: false,
          settingsPath: resolved.settingsPath,
          repositories: [],
        };
      }

      const bundleDirectory = path.join(taskDir, 'iac');
      await fs.mkdir(bundleDirectory, { recursive: true });
      const usedBundleNames = new Set();
      const publicRepositories = [];

      for (const entry of resolved.repositories) {
        if (entry.status !== 'ready') {
          publicRepositories.push({
            name: null,
            selector: entry.selector,
            source_path: entry.source_path || null,
            sourcePath: entry.source_path || null,
            source: entry.source || 'settings',
            bundle: null,
            bundleFile: null,
            head: null,
            baseCommit: null,
            sourceHead: null,
            branch: null,
            snapshot: false,
            workingChanges: false,
            workingStatus: '',
            readOnly: true,
            status: entry.status,
          });
          continue;
        }

        const repository = await inspectRepository(entry.source_path);
        const baseName = repository.name
          .normalize('NFKD')
          .replace(/[^a-zA-Z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .toLowerCase() || 'iac-repo';
        let bundleName = `${baseName}.bundle`;
        let suffix = 2;
        while (usedBundleNames.has(bundleName)) {
          bundleName = `${baseName}-${suffix}.bundle`;
          suffix += 1;
        }
        usedBundleNames.add(bundleName);

        const bundleFile = `iac/${bundleName}`;
        const bundlePath = path.join(taskDir, bundleFile);
        let taskRepository;
        if (repository.hasHead && repository.isClean) {
          await createBundle(repository, bundlePath);
          taskRepository = {
            ...repository,
            sourceHead: repository.baseCommit,
            isSnapshot: false,
            snapshotFingerprint: null,
            workingChanges: false,
            workingStatus: '',
          };
        } else if (repository.hasHead) {
          const snapshotPath = path.join(scratchRoot, 'snapshots', repository.id);
          try {
            const snapshot = await createWorkingSnapshotBundle(repository, snapshotPath, bundlePath);
            taskRepository = {
              ...repository,
              sourceHead: repository.baseCommit,
              baseCommit: snapshot.baseCommit,
              isSnapshot: true,
              snapshotFingerprint: snapshot.snapshotFingerprint,
              workingChanges: true,
              workingStatus: repository.statusSummary,
            };
          } finally {
            await fs.rm(snapshotPath, { recursive: true, force: true });
          }
        } else {
          const snapshotPath = path.join(scratchRoot, 'snapshots', repository.id);
          try {
            const snapshot = await createSnapshotBundle(repository, snapshotPath, bundlePath);
            taskRepository = {
              ...repository,
              sourceHead: repository.baseCommit,
              baseCommit: snapshot.baseCommit,
              isSnapshot: true,
              snapshotFingerprint: snapshot.snapshotFingerprint,
              workingChanges: true,
              workingStatus: repository.statusSummary,
            };
          } finally {
            await fs.rm(snapshotPath, { recursive: true, force: true });
          }
        }

        const origin = await runGit(repository.path, ['remote', 'get-url', 'origin'])
          .then(({ stdout }) => stdout.trim() || null)
          .catch(() => null);
        publicRepositories.push({
          id: repository.id,
          name: repository.name,
          selector: entry.selector,
          source_path: entry.source === 'local_path' ? entry.source_path : null,
          sourcePath: entry.source === 'local_path' ? entry.source_path : null,
          source: entry.source,
          origin,
          branch: taskRepository.branch,
          head: taskRepository.baseCommit,
          baseCommit: taskRepository.baseCommit,
          sourceHead: taskRepository.sourceHead,
          snapshot: taskRepository.isSnapshot,
          workingChanges: taskRepository.workingChanges,
          workingStatus: taskRepository.workingStatus,
          bundle: bundleFile,
          bundleFile,
          readOnly: true,
          status: 'bundled',
        });
      }

      return {
        includesIacRepositories: true,
        settingsPath: resolved.settingsPath,
        repositories: publicRepositories,
      };
    } finally {
      await fs.rm(scratchRoot, { recursive: true, force: true });
    }
  }

  async exportBundle(input) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'patchwork-export-'));
    try {
      const { packagePath } = await this.createPackage({
        repositories: input.repositories,
        includeIac: input.includeIac,
        branchSelections: input.branchSelections,
      }, { exportDirectory: directory });
      return await fs.readFile(packagePath);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async createTask(input) {
    return this.createPackage(input);
  }

  async createPackage(input, { exportDirectory = null } = {}) {
    const taskText = String(input.taskText || '').trim();
    if (!exportDirectory && !taskText) throw new Error('Describe the software task before creating a package.');
    if (!Array.isArray(input.repositories) || input.repositories.length === 0) {
      throw new Error('Add at least one Git repository.');
    }
    const model = normalizeTaskModel(input.model);
    const reasoningMode = normalizeReasoningMode(input.reasoningMode);
    validateTaskConfiguration(model, reasoningMode);
    const summaryOnly = Boolean(input.summaryOnly);
    const answerOnly = Boolean(input.answerOnly);

    const repositories = await this.inspectRepositories(input.repositories.map((item) => item.path));
    const skillRepositoryPaths = Array.isArray(input.skillRepositoryPaths) && input.skillRepositoryPaths.length
      ? input.skillRepositoryPaths
      : input.repositories.map((item) => item.path);
    const selectedSkills = await this.skillService.resolveSelectedSkillIds(input.skillIds, skillRepositoryPaths);
    const requestedRepositories = new Map();
    for (const item of input.repositories) {
      const repositoryPath = await fs.realpath(item.path);
      const previous = requestedRepositories.get(repositoryPath);
      const relations = [...(previous?.relations || [])];
      for (const relation of Array.isArray(item.relations) ? item.relations : []) {
        if (!relations.some((entry) => entry.type === relation.type
          && entry.parentPath === relation.parentPath
          && entry.submodulePath === relation.submodulePath)) {
          relations.push(relation);
        }
      }
      const itemAccess = item.access === 'context'
        ? 'context'
        : item.access === 'edit'
          ? 'edit'
          : item.readOnly === true
            ? 'context'
            : 'edit';
      const itemReadOnly = itemAccess === 'context';
      requestedRepositories.set(repositoryPath, {
        ...previous,
        ...item,
        path: repositoryPath,
        readOnly: previous
          ? Boolean(previous.readOnly) && itemReadOnly
          : itemReadOnly,
        access: previous?.access === 'edit' || itemAccess === 'edit' ? 'edit' : 'context',
        origin: previous?.origin === 'manual' || item.origin !== 'manual'
          ? (previous?.origin || item.origin || 'manual')
          : 'manual',
        relations,
      });
    }
    // The checkout remains the base revision. Additional selected refs are bundled
    // for task packages as well as standalone exports, without checking them out.
    const exportBranches = new Map();
    {
      const selections = new Map();
      if (input.branchSelections != null && !Array.isArray(input.branchSelections)) {
        throw new Error('Invalid branch selection.');
      }
      for (const selection of input.branchSelections || []) {
        if (!selection || typeof selection.path !== 'string' || !Array.isArray(selection.refs)) {
          throw new Error('Invalid branch selection.');
        }
        const selectedPath = await fs.realpath(selection.path);
        if (selections.has(selectedPath) || !repositories.some((item) => item.path === selectedPath)) {
          throw new Error('Branch selection refers to an unknown or duplicate repository.');
        }
        selections.set(selectedPath, selection.refs);
      }
      for (const repository of repositories) {
        const available = await listBranches(repository);
        const availableByRef = new Map(available.map((branch) => [branch.ref, branch]));
        const requested = selections.get(repository.path) || [];
        const selected = new Set();
        for (const ref of requested) {
          if (typeof ref !== 'string' || !availableByRef.has(ref)) {
            throw new Error(`A selected branch in ${repository.name} is no longer available. Refresh the branch picker.`);
          }
          selected.add(ref);
        }
        const current = available.find((branch) => branch.current);
        if (current) selected.add(current.ref);
        exportBranches.set(repository.path, available.filter((branch) => selected.has(branch.ref)));
      }
    }

    const repositoryIdsByPath = new Map(repositories.map((repository) => [repository.path, repository.id]));
    const taskId = crypto.randomUUID();
    const taskDir = exportDirectory || this.taskDirectory(taskId);
    const bundlesDir = path.join(taskDir, 'repositories');
    await fs.mkdir(bundlesDir, { recursive: true });

    const requestedPromptIds = Array.isArray(input.promptIds)
      ? [...new Set(input.promptIds.map((id) => String(id)).filter(Boolean))]
      : [];
    const selectedPrompts = await this.promptService.resolveSelected(requestedPromptIds);
    if (selectedPrompts.length !== requestedPromptIds.length) {
      throw new Error('One or more selected saved prompts no longer exist. Refresh the prompt library and try again.');
    }
    const packagePrompts = [];
    if (selectedPrompts.length > 0) {
      const promptsDir = path.join(taskDir, 'prompts');
      await fs.mkdir(promptsDir, { recursive: true });
      for (const prompt of selectedPrompts) {
        const source = await this.promptService.getFile(prompt.id);
        const destination = path.join(promptsDir, prompt.fileName);
        await fs.copyFile(source.path, destination);
        packagePrompts.push({
          id: prompt.id,
          name: prompt.name,
          description: prompt.description,
          file: `prompts/${prompt.fileName}`,
          size: source.size,
        });
      }
    }

    const attachments = [];
    const requestedAttachments = Array.isArray(input.attachments) ? input.attachments : [];
    if (requestedAttachments.length > 0) {
      const attachmentsDir = path.join(taskDir, 'attachments');
      const usedNames = new Set();
      await fs.mkdir(attachmentsDir, { recursive: true });
      for (const item of requestedAttachments) {
        const sourcePath = typeof item === 'string' ? item : item?.path;
        if (!sourcePath) throw new Error('Choose a valid attachment file.');
        const resolvedPath = await fs.realpath(sourcePath);
        const stat = await fs.stat(resolvedPath);
        if (!stat.isFile()) throw new Error(`Task attachment is not a file: ${sourcePath}`);
        const name = uniqueAttachmentName(path.basename(resolvedPath), usedNames);
        const attachmentPath = path.join(attachmentsDir, name);
        await fs.copyFile(resolvedPath, attachmentPath);
        attachments.push({ name, path: attachmentPath, size: stat.size });
      }
    }

    const taskSkills = [];
    if (selectedSkills.length > 0) {
      const skillsRoot = path.join(taskDir, 'skills');
      await fs.mkdir(skillsRoot, { recursive: true });
      for (const skill of selectedSkills) {
        const storagePath = path.join(skillsRoot, skill.id);
        await fs.cp(skill.sourcePath, storagePath, { recursive: true, force: true });
        taskSkills.push({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          provider: skill.provider,
          scope: skill.scope,
          location: skill.location,
          directory: `skills/${skill.id}`,
          skillFile: `skills/${skill.id}/SKILL.md`,
          path: storagePath,
        });
      }
    }

    const conflictPatchFiles = [];
    if (input.conflictContext) {
      const conflictsDir = path.join(taskDir, 'conflicts');
      await fs.mkdir(conflictsDir, { recursive: true });
      for (const patch of input.conflictContext.patches || []) {
        if (!patch.localPath) continue;
        const filename = `${patch.id}.patch`;
        const relativeFile = `conflicts/${filename}`;
        await fs.copyFile(patch.localPath, path.join(conflictsDir, filename));
        conflictPatchFiles.push({ id: patch.id, file: relativeFile });
      }
      await fs.writeFile(
        path.join(taskDir, 'CONFLICTS.md'),
        conflictMarkdown(input.conflictContext, conflictPatchFiles),
      );
    }

    const publicRepositories = [];
    const taskRepositories = [];
    for (const repository of repositories) {
      const requested = requestedRepositories.get(repository.path) || {};
      const readOnly = summaryOnly || answerOnly || Boolean(requested.readOnly);
      const relations = (requested.relations || []).map((relation) => ({ ...relation }));
      const publicRelations = relations
        .filter((relation) => relation.type === 'submodule')
        .map((relation) => ({
          type: 'submodule',
          parentRepositoryId: repositoryIdsByPath.get(relation.parentPath) || null,
          path: relation.submodulePath,
          recordedCommit: relation.recordedCommit || null,
          depth: Number.isInteger(relation.depth) ? relation.depth : 0,
        }));
      const bundleFile = `repositories/${repository.id}.bundle`;
      const bundlePath = path.join(taskDir, bundleFile);
      const includedBranches = exportBranches.get(repository.path);
      const revisions = ['HEAD', ...includedBranches.map((branch) => branch.ref)];
      let taskRepository;
      if (repository.hasHead && repository.isClean) {
        await createBundle(repository, bundlePath, revisions);
        taskRepository = {
          ...repository,
          sourceHead: repository.baseCommit,
          isSnapshot: false,
          snapshotFingerprint: null,
          workingChanges: false,
          workingStatus: '',
        };
      } else if (repository.hasHead) {
        const snapshotPath = path.join(taskDir, '.snapshot', repository.id);
        try {
          const snapshot = await createWorkingSnapshotBundle(repository, snapshotPath, bundlePath,
            revisions);
          taskRepository = {
            ...repository,
            sourceHead: repository.baseCommit,
            baseCommit: snapshot.baseCommit,
            isSnapshot: true,
            snapshotFingerprint: snapshot.snapshotFingerprint,
            workingChanges: true,
            workingStatus: repository.statusSummary,
          };
        } finally {
          await fs.rm(snapshotPath, { recursive: true, force: true });
        }
      } else {
        const snapshotPath = path.join(taskDir, '.snapshot', repository.id);
        try {
          const snapshot = await createSnapshotBundle(repository, snapshotPath, bundlePath);
          taskRepository = {
            ...repository,
            sourceHead: repository.baseCommit,
            baseCommit: snapshot.baseCommit,
            isSnapshot: true,
            snapshotFingerprint: snapshot.snapshotFingerprint,
            workingChanges: true,
            workingStatus: repository.statusSummary,
          };
        } finally {
          await fs.rm(snapshotPath, { recursive: true, force: true });
        }
      }
      taskRepository.includedBranches = includedBranches;
      taskRepository.readOnly = readOnly;
      taskRepository.access = readOnly ? 'context' : 'edit';
      taskRepository.configuredAccess = requested.access === 'context' ? 'context' : 'edit';
      taskRepository.origin = requested.origin || 'manual';
      taskRepository.relations = relations;
      taskRepositories.push(taskRepository);
      publicRepositories.push({
        id: repository.id,
        name: repository.name,
        branch: repository.branch,
        includedBranches,
        baseCommit: taskRepository.baseCommit,
        sourceHead: taskRepository.sourceHead,
        snapshot: taskRepository.isSnapshot,
        workingChanges: taskRepository.workingChanges,
        workingStatus: taskRepository.workingStatus,
        bundleFile,
        readOnly,
        access: taskRepository.configuredAccess,
        origin: taskRepository.origin,
        relations: publicRelations,
      });
    }

    const iacPackage = await this.packageIacRepositories(taskDir, Boolean(input.includeIac));

    const createdAt = new Date().toISOString();
    const packageAttachments = attachments.map(({ name, size }) => ({
      name,
      size,
      file: `attachments/${name}`,
    }));
    const packageSkills = taskSkills.map(({ path: _path, ...skill }) => skill);
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      ...(exportDirectory ? {} : { taskId }),
      createdAt,
      repositories: publicRepositories,
      includesIacRepositories: iacPackage.includesIacRepositories,
      iacSettingsPath: iacPackage.includesIacRepositories ? iacPackage.settingsPath : null,
      iac_settings_path: iacPackage.includesIacRepositories ? iacPackage.settingsPath : null,
      includes_iac_repos: iacPackage.includesIacRepositories,
      iac_repos: iacPackage.repositories,
      attachments: packageAttachments,
      skills: packageSkills,
      prompts: packagePrompts,
      answerOnly,
    };
    const taskMarkdown = `# Software task\n\n${taskText}\n`;
    const agentInstructions = exportDirectory
      ? `# Repository bundle export

This archive contains the selected Git repositories and no task.
Read manifest.json for each repository's bundleFile and baseCommit. Clone each
bundle into a separate directory and check out its baseCommit to restore the
captured files, including any uncommitted changes represented by a snapshot.
The includedBranches array lists the selected local and remote-tracking refs for
that repository. The checkout's baseCommit remains the default working tree;
selected local branches are available to check out after cloning. If a selected
remote-tracking ref is not present in the clone, fetch it explicitly from the
bundle using its includedBranches ref name.
Submodule repositories are bundled separately; use their relations in the manifest.
Any iac_repos entries are read-only infrastructure context.
`
      : buildAgentInstructions(taskId, packageSkills, {
        summaryOnly,
        answerOnly,
        includeIac: Boolean(input.includeIac),
        prompts: packagePrompts,
      });

    await Promise.all([
      fs.writeFile(path.join(taskDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`),
      ...(exportDirectory ? [] : [fs.writeFile(path.join(taskDir, 'TASK.md'), taskMarkdown)]),
      fs.writeFile(path.join(taskDir, 'AGENTS.md'), agentInstructions),
    ]);

    const packagePath = path.join(taskDir, `chatgpt-ide-task-${taskId}.zip`);
    const zip = new AdmZip();
    zip.addLocalFile(path.join(taskDir, 'manifest.json'));
    if (!exportDirectory) zip.addLocalFile(path.join(taskDir, 'TASK.md'));
    zip.addLocalFile(path.join(taskDir, 'AGENTS.md'));
    if (input.conflictContext) zip.addLocalFile(path.join(taskDir, 'CONFLICTS.md'));
    for (const prompt of packagePrompts) {
      addStoredLocalFile(zip, path.join(taskDir, prompt.file), 'prompts');
    }
    for (const repository of publicRepositories) {
      addStoredLocalFile(zip, path.join(taskDir, repository.bundleFile), 'repositories');
    }
    for (const repository of iacPackage.repositories) {
      if (repository.bundleFile) addStoredLocalFile(zip, path.join(taskDir, repository.bundleFile), 'iac');
    }
    for (const attachment of attachments) zip.addLocalFile(attachment.path, 'attachments');
    for (const skill of taskSkills) zip.addLocalFolder(skill.path, skill.directory);
    for (const patch of conflictPatchFiles) zip.addLocalFile(path.join(taskDir, patch.file), 'conflicts');
    await fs.writeFile(packagePath, await zip.toBufferPromise());
    if (exportDirectory) return { packagePath };
    const packageStat = await fs.stat(packagePath);

    const record = {
      ...manifest,
      taskText,
      model,
      reasoningMode,
      skills: taskSkills,
      prompts: packagePrompts,
      promptIds: packagePrompts.map((prompt) => prompt.id),
      includeIac: Boolean(input.includeIac),
      autoApply: input.autoApply !== false,
      summaryOnly,
      answerOnly,
      transport: 'zip-git-bundle',
      resultTransport: answerOnly ? null : 'downloaded-text-file',
      treeId: input.tree?.id || null,
      treeName: input.tree?.name || null,
      mergeResolution: Boolean(input.mergeResolution),
      resolvesTaskId: input.resolvesTaskId ? String(input.resolvesTaskId) : null,
      conversationId: null,
      conversationTitle: null,
      chatStatus: null,
      chatStatusRaw: null,
      chatFinishedAt: null,
      resultFilename: answerOnly ? null : `chatgpt-ide-result-${taskId}.txt`,
      sourceRepositoryPath: input.tree?.repositoryPath
        || (taskRepositories.length === 1 ? taskRepositories[0].path : null),
      chatgptProject: input.chatgptProject?.id ? {
        id: String(input.chatgptProject.id),
        shortUrl: input.chatgptProject.shortUrl ? String(input.chatgptProject.shortUrl) : null,
        name: String(input.chatgptProject.name || '').trim() || 'ChatGPT project',
      } : null,
      packagePath,
      attachments,
      handoffPrompt: buildHandoffPrompt(taskId, taskText, attachments, packageSkills, {
        summaryOnly,
        answerOnly,
        includeIac: Boolean(input.includeIac),
        prompts: packagePrompts,
      }),
      repositories: taskRepositories,
      state: 'prepared',
      revision: 0,
      result: null,
      turns: [],
      activeTurnId: null,
    };
    await this.saveTask(record);
    return record;
  }

  async saveTask(task) {
    const taskDir = this.taskDirectory(task.taskId);
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, 'task.json'), `${JSON.stringify(task, null, 2)}\n`);
  }

  async getTask(taskId) {
    const raw = await fs.readFile(path.join(this.taskDirectory(taskId), 'task.json'), 'utf8');
    return JSON.parse(raw);
  }

  async updateTask(taskId, update) {
    return this.mutateTask(taskId, () => update);
  }

  async queueTaskMutation(taskId, work) {
    const previous = this.taskMutationQueues.get(taskId) || Promise.resolve();
    const operation = previous.catch(() => {}).then(work);
    this.taskMutationQueues.set(taskId, operation);
    operation.finally(() => {
      if (this.taskMutationQueues.get(taskId) === operation) this.taskMutationQueues.delete(taskId);
    }).catch(() => {});
    return operation;
  }

  async mutateTask(taskId, mutate) {
    return this.queueTaskMutation(taskId, async () => {
      const task = await this.getTask(taskId);
      const update = await mutate(task);
      if (!update) return task;
      if (update.state && update.state !== task.state
        && !TASK_STATE_TRANSITIONS.get(task.state)?.has(update.state)) {
        throw new Error(`Invalid task state transition: ${task.state} -> ${update.state}.`);
      }
      const next = {
        ...task,
        ...update,
        revision: Number.isSafeInteger(task.revision) ? task.revision + 1 : 1,
        updatedAt: new Date().toISOString(),
      };
      await this.saveTask(next);
      return next;
    });
  }

  async transitionTask(taskId, allowedStates, update, action = 'change state') {
    const allowed = new Set(allowedStates);
    return this.mutateTask(taskId, (task) => {
      if (!allowed.has(task.state)) {
        throw new Error(`Cannot ${action} while the task is ${task.state}.`);
      }
      return typeof update === 'function' ? update(task) : update;
    });
  }

  async markSubmitted(taskId, input = {}) {
    return this.transitionTask(taskId, ['prepared', 'submitted'], (task) => ({
      state: 'submitted',
      submittedAt: task.submittedAt || new Date().toISOString(),
      conversationUrl: input.conversationUrl,
      conversationId: input.conversationId || task.conversationId || null,
      conversationTitle: input.conversationTitle || task.conversationTitle || null,
      chatStatus: 'streaming',
      chatStatusRaw: 'IS_STREAMING',
      chatFinishedAt: null,
      model: input.model || task.model,
      reasoningMode: input.reasoningMode || task.reasoningMode,
      error: null,
    }), 'mark it submitted');
  }

  async markFailed(taskId, message) {
    return this.transitionTask(taskId, ['prepared', 'submitted', 'failed'], {
      state: 'failed',
      error: message,
    }, 'mark it failed');
  }

  async updateChatStatus(taskId, status, rawStatus = null, conversationId = null, message = null) {
    return this.mutateTask(taskId, (task) => {
      const turn = followUpTurn(task);
      if (turn) {
        if (turn.state === 'awaiting-result') return null;
        return this.followUpChatStatusUpdate(task, turn, status, conversationId, message);
      }

      if (TERMINAL_TASK_STATES.has(task.state)) return null;
      if (['completed', 'failed'].includes(task.chatStatus)) return null;

      const finished = status !== 'streaming';
      return {
        state: task.answerOnly && finished ? status : task.state,
        conversationId: conversationId || task.conversationId || null,
        chatStatus: status,
        chatStatusRaw: rawStatus || (status === 'streaming' ? 'IS_STREAMING' : status === 'failed' ? 'FAILURE' : 'COMPLETED'),
        chatFinishedAt: finished ? task.chatFinishedAt || new Date().toISOString() : null,
        error: task.answerOnly && status === 'failed'
          ? (message || 'ChatGPT stopped before completing the answer.')
          : task.error || null,
      };
    });
  }

  async updateConversationTitle(taskId, title) {
    const task = await this.getTask(taskId);
    const conversationTitle = normalizeConversationTitle(title).slice(0, 240);
    if (!conversationTitle || conversationTitle === task.conversationTitle) return task;
    return this.updateTask(taskId, { conversationTitle });
  }

  async createFollowUp(taskId, input = {}) {
    if (this.followUpCreationLocks.has(taskId)) {
      throw new Error('Another follow-up turn is already being created for this task.');
    }
    this.followUpCreationLocks.add(taskId);
    try {
      const task = await this.getTask(taskId);
      if (task.summaryOnly) throw new Error('Git Summary tasks do not accept follow-up conversation turns.');
      if (task.mergeResolution) throw new Error('Conflict-resolution tasks must use the existing resolution workflow.');
      if (task.state === 'conflicted') throw new Error('Resolve the task conflict before starting a normal follow-up.');
      if (task.state === 'failed') throw new Error('This task is in a failed state and cannot accept another follow-up.');
      if (task.state === 'submitted') throw new Error('The task is still generating its current response. Wait for it to finish before starting a follow-up.');
      if (task.applyInProgress) throw new Error('The task result is being applied. Wait for the apply operation to finish.');
      if (followUpTurn(task)) throw new Error('Another follow-up turn is already active for this task.');
      if (!isChatGPTConversationUrl(task.conversationUrl)) {
        throw new Error('This task has no valid ChatGPT conversation for follow-up.');
      }
      const routeConversationId = conversationIdFromRouteUrl(task.conversationUrl);
      if (task.conversationId && routeConversationId && task.conversationId !== routeConversationId) {
        throw new Error('The saved ChatGPT conversation ID does not match the task conversation URL.');
      }
      const conversationId = task.conversationId || routeConversationId;
      if (!conversationId) throw new Error('This task has no usable ChatGPT conversation ID for follow-up.');

      const mode = normalizeFollowUpMode(input.mode);
      const prompt = String(input.prompt || '').trim();
      if (!prompt) throw new Error('Describe the follow-up before sending it.');
      const resolvedPrompt = String(input.resolvedPrompt || prompt).trim();
      const model = normalizeTaskModel(input.model ?? task.model);
      const reasoningMode = normalizeReasoningMode(input.reasoningMode ?? task.reasoningMode);
      validateTaskConfiguration(model, reasoningMode);
      const promptIds = Array.isArray(input.promptIds) ? input.promptIds.map((id) => String(id)).filter(Boolean) : [];
      const promptFiles = Array.isArray(input.promptFiles)
        ? input.promptFiles
          .map((item) => ({ id: String(item?.id || ''), name: String(item?.name || '') }))
          .filter((item) => item.id && item.name)
        : [];
      const taskSkillIds = new Set((Array.isArray(task.skills) ? task.skills : []).map((skill) => String(skill.id)));
      const skillIds = Array.isArray(input.skillIds) ? input.skillIds.map((id) => String(id)).filter(Boolean) : [];
      if (skillIds.some((id) => !taskSkillIds.has(id))) {
        throw new Error('A follow-up can only reuse skills that were already included in the task package.');
      }
      const attachments = (Array.isArray(input.attachments) ? input.attachments : [])
        .map((attachment) => ({
          name: String(attachment?.name || '').trim().slice(0, 180),
          size: Number.isFinite(Number(attachment?.size)) ? Number(attachment.size) : null,
        }))
        .filter((attachment) => attachment.name);
      const createdAt = new Date().toISOString();
      const turn = {
        id: crypto.randomUUID(),
        mode,
        prompt,
        resolvedPrompt,
        model,
        reasoningMode,
        promptIds,
        promptFiles,
        skillIds,
        attachments,
        state: 'created',
        createdAt,
        submittedAt: null,
        completedAt: null,
        failedAt: null,
        error: null,
        resultSourceFile: null,
        conversationId,
        conversationUrl: task.conversationUrl,
        resumeState: task.state,
        resumeChatStatus: task.chatStatus || null,
      };

      return this.mutateTask(taskId, (current) => {
        if (current.state === 'conflicted') throw new Error('Resolve the task conflict before starting a normal follow-up.');
        if (current.state === 'failed') throw new Error('This task is in a failed state and cannot accept another follow-up.');
        if (current.state === 'submitted') throw new Error('The task is still generating its current response. Wait for it to finish before starting a follow-up.');
        if (current.applyInProgress) throw new Error('The task result is being applied. Wait for the apply operation to finish.');
        if (followUpTurn(current)) throw new Error('Another follow-up turn is already active for this task.');

        let currentRepositories = current.repositories;
        let currentResultFilename = current.resultFilename;
        let currentResultTransport = current.resultTransport;
        if (mode === 'agent' && current.answerOnly) {
          currentRepositories = (Array.isArray(current.repositories) ? current.repositories : []).map((repository) => {
            const configuredAccess = repository.configuredAccess || repository.access || 'edit';
            const readOnly = configuredAccess === 'context';
            return {
              ...repository,
              readOnly,
              access: readOnly ? 'context' : 'edit',
            };
          });
          currentResultFilename = currentResultFilename || `chatgpt-ide-result-${current.taskId}.txt`;
          currentResultTransport = 'downloaded-text-file';
        }
        const currentTurn = {
          ...turn,
          resumeState: current.state,
          resumeChatStatus: current.chatStatus || null,
        };
        return {
          repositories: currentRepositories,
          resultFilename: currentResultFilename,
          resultTransport: currentResultTransport,
          conversationId: current.conversationId || conversationId,
          turns: [...(Array.isArray(current.turns) ? current.turns : []), currentTurn],
          activeTurnId: currentTurn.id,
          chatStatus: 'streaming',
          chatStatusRaw: 'IS_STREAMING',
          chatFinishedAt: null,
          error: null,
        };
      });
    } finally {
      this.followUpCreationLocks.delete(taskId);
    }
  }

  async markFollowUpSubmitted(taskId, turnId, input = {}) {
    return this.mutateTask(taskId, (task) => {
      const turn = followUpTurn(task);
      if (!turn || turn.id !== turnId) throw new Error('The follow-up turn is no longer active.');
      if (!['created', 'submitted'].includes(turn.state)) throw new Error('The follow-up turn is no longer waiting to be submitted.');
      const submittedAt = turn.submittedAt || new Date().toISOString();
      const turns = (task.turns || []).map((item) => (item.id === turnId
        ? {
          ...item,
          state: 'submitted',
          submittedAt,
          conversationId: input.conversationId || item.conversationId || task.conversationId || null,
          model: input.model || item.model,
          reasoningMode: input.reasoningMode || item.reasoningMode,
          error: null,
        }
        : item));
      return {
        turns,
        conversationId: input.conversationId || task.conversationId || turn.conversationId || null,
        chatStatus: 'streaming',
        chatStatusRaw: 'IS_STREAMING',
        chatFinishedAt: null,
        error: null,
      };
    });
  }

  followUpChatStatusUpdate(task, turn, status, conversationId = null, message = null) {
    const now = new Date().toISOString();
    const turns = (task.turns || []).map((item) => {
      if (item.id !== turn.id) return item;
      if (status === 'streaming') return { ...item, state: 'submitted', error: null };
      if (status === 'failed') return {
        ...item,
        state: 'failed',
        failedAt: now,
        completedAt: null,
        error: message || 'ChatGPT stopped before completing the follow-up.',
      };
      if (turn.mode === 'agent') return {
        ...item,
        state: 'awaiting-result',
        completedAt: null,
        error: null,
      };
      return {
        ...item,
        state: 'completed',
        completedAt: now,
        error: null,
      };
    });
    const completed = status === 'completed' && turn.mode === 'ask';
    const failed = status === 'failed';
    const nextState = completed && !task.result && ['prepared', 'submitted'].includes(task.state)
      ? 'completed'
      : task.state;
    return {
      state: failed ? task.state : nextState,
      conversationId: conversationId || task.conversationId || turn.conversationId || null,
      chatStatus: status,
      chatStatusRaw: status === 'streaming' ? 'IS_STREAMING' : status === 'failed' ? 'FAILURE' : 'COMPLETED',
      chatFinishedAt: status === 'streaming' ? null : now,
      turns,
      activeTurnId: completed || failed ? null : turn.id,
      error: failed ? (message || 'ChatGPT stopped before completing the follow-up.') : null,
    };
  }

  async updateFollowUpChatStatus(taskId, status, conversationId = null, message = null, expectedTurnId = null) {
    return this.mutateTask(taskId, (task) => {
      const turn = followUpTurn(task);
      if (!turn) return null;
      if (expectedTurnId && turn.id !== expectedTurnId) {
        throw new Error('The follow-up turn is no longer active.');
      }
      return this.followUpChatStatusUpdate(task, turn, status, conversationId, message);
    });
  }

  async failFollowUp(taskId, turnId, message) {
    return this.updateFollowUpChatStatus(taskId, 'failed', null, message, turnId);
  }

  async completeFollowUpResult(taskId, turnId, resultSourceFile, taskState = null) {
    return this.mutateTask(taskId, (task) => {
      const turn = followUpTurn(task);
      if (!turn || turn.id !== turnId) return null;
      const now = new Date().toISOString();
      const failed = ['failed', 'conflicted'].includes(taskState || task.state);
      const turns = (task.turns || []).map((item) => (item.id === turnId
        ? {
          ...item,
          state: failed ? 'failed' : 'completed',
          completedAt: failed ? null : now,
          failedAt: failed ? now : null,
          error: failed ? (task.error || 'The follow-up result could not be applied.') : null,
          resultSourceFile: resultSourceFile || item.resultSourceFile || null,
        }
        : item));
      return {
        turns,
        activeTurnId: null,
        chatStatus: failed ? 'failed' : 'completed',
        chatStatusRaw: failed ? 'FAILURE' : 'COMPLETED',
        chatFinishedAt: task.chatFinishedAt || now,
        error: failed ? task.error : null,
      };
    });
  }

  async setTarget(taskId, target = {}) {
    const task = await this.getTask(taskId);
    if (['applied', 'rolled-back', 'resolved'].includes(task.state)) {
      throw new Error('This task can no longer change its apply target.');
    }
    const writableRepositories = (Array.isArray(task.repositories) ? task.repositories : [])
      .filter((repository) => !repository.readOnly);
    if (writableRepositories.length !== 1) {
      throw new Error('Coding trees currently support one editable repository for this task.');
    }
    const repositoryPath = String(target.repositoryPath || '').trim();
    if (!repositoryPath) throw new Error('Choose a valid task target.');
    const repository = await inspectRepository(repositoryPath);
    const targetTree = target.tree || null;
    return this.mutateTask(taskId, (current) => {
      if (TERMINAL_TASK_STATES.has(current.state)) {
        throw new Error('This task can no longer change its apply target.');
      }
      const currentWritable = (Array.isArray(current.repositories) ? current.repositories : [])
        .filter((entry) => !entry.readOnly);
      if (currentWritable.length !== 1) {
        throw new Error('Coding trees currently support one editable repository for this task.');
      }
      const writableId = currentWritable[0].id;
      const repositories = current.repositories.map((entry) => (entry.id === writableId
        ? {
          ...entry,
          name: repository.name,
          path: repository.path,
          branch: repository.branch,
          readOnly: false,
        }
        : entry));
      return {
        treeId: targetTree?.id || null,
        treeName: targetTree?.name || null,
        sourceRepositoryPath: current.sourceRepositoryPath || targetTree?.repositoryPath || repository.path,
        repositories,
      };
    });
  }

  async deleteTask(taskId) {
    return this.queueTaskMutation(taskId, async () => {
      const task = await this.getTask(taskId);
      await fs.rm(this.taskDirectory(task.taskId), { recursive: true, force: true });
      return task;
    });
  }

  async listTasks() {
    await this.initialize();
    const entries = await fs.readdir(this.tasksRoot, { withFileTypes: true });
    const tasks = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        tasks.push(await this.getTask(entry.name));
      } catch {
        // Ignore incomplete task directories left by an interrupted packaging operation.
      }
    }
    return tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }
}

module.exports = {
  FOLLOW_UP_ACTIVE_STATES,
  SCHEMA_VERSION,
  TaskService,
  buildAgentInstructions,
  buildHandoffPrompt,
  resolveTreeTaskRepositories,
  buildFollowUpPrompt,
  followUpTurn,
  normalizeFollowUpMode,
};
