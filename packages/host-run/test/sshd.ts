import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import type { Host } from '../src/hosts.js';

async function freePort(): Promise<number> {
  let server: Server = createServer();
  await new Promise<void>((resolve: () => void): Server => server.listen(0, '127.0.0.1', resolve));
  const { port }: AddressInfo = server.address() as AddressInfo; // A listening TCP server always has one.
  await new Promise<void>((resolve: () => void): Server => server.close((): void => resolve()));
  return port;
}

/** A connection that is cut once this many bytes have gone one way. */
export type Cut = {
  readonly direction: 'to-host' | 'from-host';
  readonly afterBytes: number;
  /** How many connections to cut before letting them through again. */
  readonly times: number;
};

/** A real sshd on this machine with keys, a home folder and a port of its own, behind a line that can be cut. */
export class TestHost {
  readonly folder: string;
  readonly home: string;
  /** Has a space in it, like some disks do. */
  readonly root: string;
  private readonly sshd: ChildProcess;
  private readonly line: Server;
  private readonly port: number;
  private readonly sockets: Set<Socket>;
  private cut: Cut | undefined;
  private isDown: boolean;

  private constructor(folder: string, sshd: ChildProcess, sshdPort: number, port: number) {
    this.folder = folder;
    this.home = path.join(folder, 'home');
    this.root = path.join(folder, 'home', 'big disk', 'runs');
    this.sshd = sshd;
    this.port = port;
    this.sockets = new Set();
    this.isDown = false;
    this.line = createServer((near: Socket): void => this.join(near, sshdPort));
    this.line.listen(port, '127.0.0.1');
  }

  static async start(): Promise<TestHost> {
    const folder: string = mkdtempSync(path.join(tmpdir(), 'host-run-test-'));
    const home: string = path.join(folder, 'home');
    mkdirSync(home);
    const keygen: (name: string) => Buffer = (name: string): Buffer =>
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', path.join(folder, name)]);
    keygen('host_key');
    keygen('user_key');
    // What a login shell says before the command runs must not end up in the output.
    writeFileSync(path.join(home, '.bashrc'), 'echo "welcome to this machine" >&2\n');
    if (process.getuid?.() === 0) mkdirSync('/run/sshd', { recursive: true });
    const sshdPort: number = await freePort();
    const port: number = await freePort();
    const config: string = path.join(folder, 'sshd_config');
    const settings: readonly string[] = [
      `Port ${sshdPort}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${path.join(folder, 'host_key')}`,
      `AuthorizedKeysFile ${path.join(folder, 'user_key.pub')}`,
      `PidFile ${path.join(folder, 'sshd.pid')}`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PermitRootLogin prohibit-password',
      'StrictModes no',
      'UsePAM no',
      'MaxStartups 50',
      // TEST_HOST_PATH puts another python3 first, to test the host half on the version a Mac has.
      `SetEnv HOME=${home} PATH=${[process.env['TEST_HOST_PATH'], process.env['PATH']].filter(Boolean).join(':')}`,
    ];
    writeFileSync(config, `${settings.join('\n')}\n`);
    const publicKey: string = readFileSync(path.join(folder, 'host_key.pub'), 'utf8');
    writeFileSync(path.join(folder, 'known_hosts'), `[127.0.0.1]:${port} ${publicKey}`);
    const sshd: ChildProcess = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: 'ignore' });
    const host: TestHost = new TestHost(folder, sshd, sshdPort, port);
    await host.waitUntilUp(sshdPort);
    return host;
  }

  /** The entry a host list would hold for it. */
  entry(changes: Partial<Host> = {}): Host {
    return {
      name: 'mac',
      ssh: [
        '-F', 'none',
        '-i', path.join(this.folder, 'user_key'),
        '-p', String(this.port),
        '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${path.join(this.folder, 'known_hosts')}`,
        `${userInfo().username}@127.0.0.1`,
      ],
      root: this.root,
      minFreeGb: 0,
      path: [],
      env: {},
      can: [],
      slots: {},
      ...changes,
    };
  }

  cutConnections(cut: Cut): void {
    this.cut = cut;
  }

  /** Drops every open connection at once, as a laptop leaving the network does. */
  dropAll(): void {
    for (const socket of this.sockets) socket.destroy();
  }

  setDown(isDown: boolean): void {
    this.isDown = isDown;
    if (isDown) this.dropAll();
  }

  stop(): void {
    this.dropAll();
    this.line.close();
    this.sshd.kill();
    rmSync(this.folder, { recursive: true, force: true });
  }

  private join(near: Socket, sshdPort: number): void {
    if (this.isDown) {
      near.destroy();
      return;
    }
    let far: Socket = connect(sshdPort, '127.0.0.1');
    let isCut: boolean = false;
    const pass: (from: Socket, to: Socket, direction: Cut['direction']) => void = (from: Socket, to: Socket, direction: Cut['direction']): void => {
      let passed: number = 0;
      this.sockets.add(from);
      from.on('data', (chunk: Buffer): void => {
        passed += chunk.length;
        const cut: Cut | undefined = this.cut;
        if (!isCut && cut !== undefined && cut.direction === direction && passed > cut.afterBytes) {
          isCut = true;
          this.cut = cut.times > 1 ? { ...cut, times: cut.times - 1 } : undefined;
          near.destroy();
          far.destroy();
          return;
        }
        to.write(chunk);
      });
      from.on('error', (): Socket => to.destroy());
      from.on('close', (): void => {
        this.sockets.delete(from);
        to.end();
      });
    };
    pass(near, far, 'to-host');
    pass(far, near, 'from-host');
  }

  private async waitUntilUp(sshdPort: number): Promise<void> {
    for (let attempt: number = 0; attempt < 100; attempt += 1) {
      const isUp: boolean = await new Promise<boolean>((resolve: (isUp: boolean) => void): void => {
        let socket: Socket = connect(sshdPort, '127.0.0.1');
        socket.once('connect', (): void => {
          socket.destroy();
          resolve(true);
        });
        socket.once('error', (): void => resolve(false));
      });
      if (isUp) return;
      await new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, 50);
      });
    }
    throw new Error('sshd did not start');
  }
}
