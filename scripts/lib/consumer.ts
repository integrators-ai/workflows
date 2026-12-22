// What a consumer repo is: its workflow files, and what it calls from
// integrators-ai/workflows. The audit and setup-consumer expect different
// things of a repo depending on that.
import { ORG, get, readFile } from './github.ts';
import { gateBranchTargets } from './gate.ts';
import { parseWorkflow, triggers, workflowBranch, type Workflow } from './workflow.ts';

const CI_CALL = /\/workflows\/\.github\/workflows\/(ci|ci-images)\.yml@/;

export interface Consumer {
    repo: string;
    defaultBranch: string;
    /** The branch `workflows` come from: the ref asked for, else the default branch, or develop when only develop's call this repo. */
    workflowsFrom: string;
    workflows: Workflow[];
    /** Workflow files that could not be read or parsed, with the reason. */
    unreadable: { file: string; reason: string }[];
    /** All workflow text, for the reference checks. */
    all: string;
    calls: boolean;
    hasCi: boolean;
    deploys: boolean;
    publishes: boolean;
    swarm: boolean;
    pages: boolean;
    /** Releases through cd-gate: a release tag is how this repo goes live, whatever the target. */
    releases: boolean;
    /** Calls cd-pages from a workflow that runs on a release: Pages is published from the release tag. */
    pagesOnRelease: boolean;
    hasDevelop: boolean;
    hasAcceptance: boolean;
    /** Deploys develop to staging: cd-gate's branch-targets name it. */
    staging: boolean;
    /** Deploys acceptance: cd-gate's branch-targets name it and the branch exists. */
    acceptance: boolean;
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
    return (await get(`/repos/{owner}/{repo}/branches/{branch}`, { owner: ORG, repo, branch })) !== null;
}

type Read = Pick<Consumer, 'workflows' | 'unreadable' | 'all'>;

async function readWorkflows(repo: string, ref: string): Promise<Read> {
    const entries = (await get<{ name: string; type: string }[]>(`/repos/{owner}/{repo}/contents/{path}`, { owner: ORG, repo, path: '.github/workflows', ref })) ?? [];
    const workflows: Workflow[] = [];
    const unreadable: Consumer['unreadable'] = [];
    for (const e of entries.filter(x => x.type === 'file' && /\.ya?ml$/.test(x.name))) {
        const text = await readFile(repo, `.github/workflows/${e.name}`, ref);
        if (text === null) {
            unreadable.push({ file: e.name, reason: 'cannot read' });
            continue;
        }
        try {
            workflows.push(parseWorkflow(e.name, text));
        } catch {
            unreadable.push({ file: e.name, reason: 'not valid YAML' });
        }
    }
    return { workflows, unreadable, all: workflows.map(w => w.text).join('\n') };
}

const callsUs = (r: Read): boolean => r.all.includes(`${ORG}/workflows/`);

/**
 * The workflows on `ref`; without `ref`, those on the default branch, or on
 * develop when only develop's call this repo. null when the repo cannot be read.
 */
export async function loadConsumer(repo: string, ref?: string): Promise<Consumer | null> {
    const meta = await get<{ default_branch: string }>(`/repos/{owner}/{repo}`, { owner: ORG, repo });
    if (!meta) return null;

    const hasDevelop = await branchExists(repo, 'develop');
    const hasAcceptance = await branchExists(repo, 'acceptance');
    const first = ref ?? meta.default_branch;
    const onFirst = await readWorkflows(repo, first);
    const candidates = [{ branch: first, read: onFirst }];
    if (!ref && hasDevelop && first !== 'develop' && !callsUs(onFirst)) candidates.push({ branch: 'develop', read: await readWorkflows(repo, 'develop') });
    const workflowsFrom = workflowBranch(candidates.map(x => ({ branch: x.branch, calls: callsUs(x.read) })));
    const chosen = candidates.find(x => x.branch === workflowsFrom)?.read ?? onFirst;
    const { workflows, unreadable, all } = chosen;

    const deploys = /\/workflows\/\.github\/workflows\/(cd-swarm)\.yml@/.test(all);
    const targets = gateBranchTargets(workflows);
    return {
        repo,
        defaultBranch: meta.default_branch,
        workflowsFrom,
        workflows,
        unreadable,
        all,
        calls: callsUs(chosen),
        hasCi: CI_CALL.test(all),
        deploys,
        publishes: all.includes('cd-packages.yml@'),
        swarm: all.includes('cd-swarm.yml@'),
        pages: all.includes('cd-pages.yml@'),
        releases: all.includes('cd-gate.yml@'),
        pagesOnRelease: workflows.some(wf => wf.text.includes('cd-pages.yml@') && 'release' in triggers(wf)),
        hasDevelop,
        hasAcceptance,
        staging: deploys && hasDevelop && (targets === null || targets.includes('staging')),
        acceptance: deploys && hasDevelop && hasAcceptance && (targets === null || targets.includes('acceptance')),
    };
}
