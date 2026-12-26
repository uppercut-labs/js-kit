import { HostRunError } from './errors.js';
import type { Host } from './hosts.js';
import { type CommandResult, runGit, type Snapshot } from './snapshot.js';
import { lastWords, pause, sshDestination, sshOptions } from './ssh.js';

const SEND_TRIES: number = 3;

/** One word for the shell that git starts ssh with, and for a remote path. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_./=:,@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * Pushes the commit into the host's bare repository, with only the objects it lacks. Git checks every object on arrival
 * and moves the ref last, so a copy that was cut short leaves nothing behind and is simply sent again.
 */
export async function sendCommit(host: Host, repository: string, snapshot: Snapshot, runId: string, say: (text: string) => void): Promise<void> {
  const env: Readonly<Record<string, string>> = {
    GIT_SSH_COMMAND: ['ssh', ...sshOptions(host)].map(shellWord).join(' '),
    GIT_SSH_VARIANT: 'ssh',
    GIT_TERMINAL_PROMPT: '0',
  };
  const settings: readonly string[] = ['push.gpgSign=false', 'push.followTags=false', 'push.recurseSubmodules=no'];
  const args: readonly string[] = [
    ...settings.flatMap((setting: string): readonly string[] => ['-c', setting]),
    'push', '--quiet', '--no-verify', '--force',
    `${sshDestination(host)}:${repository}`,
    `${snapshot.commit}:refs/host-run/run/${runId}`,
  ];
  for (let attempt: number = 1; ; attempt += 1) {
    const result: CommandResult = await runGit(snapshot.repo, args, { env });
    if (result.code === 0) return;
    if (attempt >= SEND_TRIES) {
      throw new HostRunError('host', `${host.name}: could not send the commit after ${SEND_TRIES} tries: ${lastWords(result.stderr)}`);
    }
    say(`sending the commit failed (${lastWords(result.stderr)}); trying again`);
    await pause(1000 * attempt);
  }
}
