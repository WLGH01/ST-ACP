import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function invalidProxy() {
    return Object.assign(new Error('请输入有效的 http:// 或 socks5:// 代理地址及端口'), { statusCode: 400 });
}

function normalizeProxy(raw) {
    if (typeof raw !== 'string' || raw.length > 2048) throw invalidProxy();
    if (!raw.trim()) return '';
    let url;
    try {
        if (!/^(http|socks5):\/\/[^/?#\\\s]+$/i.test(raw.trim().replace(/\/$/, ''))) throw invalidProxy();
        url = new URL(raw.trim());
        decodeURIComponent(url.username);
        decodeURIComponent(url.password);
    } catch { throw invalidProxy(); }
    if (!url.hostname || !['http:', 'socks5:'].includes(url.protocol)
        || url.port === '0' || (url.protocol === 'socks5:' && !url.port)) throw invalidProxy();
    return url.href.replace(/\/$/, '');
}

// 独立于登录目录，禁止把凭据返回给浏览器或写进同步设置。
// 只连接用户设置的代理。验证 CONNECT 隧道后立即关闭，不发出 Google API 请求。
const tunnelError = () => Object.assign(new Error('代理连接或认证失败，已阻止直连。请检查代理设置。'), {
    code: 'ACP_PROXY_UNAVAILABLE', statusCode: 502
});

function checkTunnel(value) {
    const proxy = new URL(value);
    const host = 'oauth2.googleapis.com';
    const user = Buffer.from(decodeURIComponent(proxy.username));
    const pass = Buffer.from(decodeURIComponent(proxy.password));
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({
            host: proxy.hostname.replace(/^\[|\]$/g, ''), port: Number(proxy.port || 80)
        });
        let done = false;
        const finish = ok => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.destroy();
            if (ok) resolve();
            else reject(tunnelError());
        };
        const timer = setTimeout(() => finish(false), 5000);
        socket.on('error', () => finish(false));
        socket.once('close', () => finish(false));
        let buffer = Buffer.alloc(0);
        let stage = 'method';
        const auth = user.length || pass.length;
        socket.once('connect', () => {
            if (proxy.protocol === 'http:') {
                const basic = Buffer.concat([user, Buffer.from(':'), pass]).toString('base64');
                const header = auth ? 'Proxy-Authorization: Basic ' + basic + '\r\n' : '';
                socket.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n' + header + '\r\n');
            } else {
                socket.write(Buffer.from([5, 1, auth ? 2 : 0]));
            }
        });
        const connect = () => {
            stage = 'reply';
            socket.write(Buffer.concat([Buffer.from([5,1,0,3,host.length]), Buffer.from(host), Buffer.from([1,187])]));
        };
        socket.on('data', chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > 16384) return finish(false);
            if (proxy.protocol === 'http:') {
                if (!buffer.includes('\r\n\r\n')) return;
                return finish(/^HTTP\/1\.[01] 2\d\d(?: |\r)/.test(buffer.toString('latin1')));
            }
            if (buffer.length < 2) return;
            if (stage === 'reply') {
                if (buffer[0] !== 5 || buffer[1] !== 0) return finish(false);
                if (buffer.length < 5) return;
                const length = {1: 10, 4: 22, 3: 7 + buffer[4]}[buffer[3]];
                if (!length || buffer[2] !== 0) return finish(false);
                if (buffer.length >= length) finish(true);
                return;
            }
            const [version, code] = buffer;
            buffer = Buffer.alloc(0);
            if (stage === 'auth') {
                if (version !== 1 || code !== 0) return finish(false);
                return connect();
            }
            if (version !== 5 || code !== (auth ? 2 : 0)) return finish(false);
            if (!auth) return connect();
            if (user.length > 255 || pass.length > 255) return finish(false);
            stage = 'auth';
            socket.write(Buffer.concat([Buffer.from([1,user.length]), user, Buffer.from([pass.length]), pass]));
        });
    });
}

export class AcpProxy {
    #value = '';
    #enabled = false;
    #file;
    #checking;
    constructor(dataDir) {
        this.#file = path.resolve(dataDir, 'acp-proxy.json');
        try {
            const config = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
            const legacy = typeof config === 'string';
            this.#value = normalizeProxy(legacy ? config : config.url);
            this.#enabled = legacy ? Boolean(this.#value) : config.enabled;
            if (typeof this.#enabled !== 'boolean' || (this.#enabled && !this.#value)) throw invalidProxy();
        } catch (error) {
            if (error.code !== 'ENOENT') throw new Error('ACP 代理配置读取失败');
        }
    }

    get protocol() { return this.#value.split(':')[0]; }
    get enabled() { return this.#enabled; }
    get checking() { return Boolean(this.#checking); }

    save(raw, enabled) {
        if (this.checking) throw Object.assign(new Error('正在检查代理，请稍后重试'), { statusCode: 409 });
        if (enabled !== undefined && typeof enabled !== 'boolean') throw invalidProxy();
        if (raw === undefined && enabled === undefined) throw invalidProxy();
        const value = raw === undefined ? this.#value : normalizeProxy(raw);
        const active = enabled ?? Boolean(value);
        if (active && !value) throw Object.assign(new Error('请先保存代理地址'), { statusCode: 400 });
        if (value) {
            fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
            const temp = this.#file + '.' + crypto.randomUUID();
            try {
                fs.writeFileSync(temp, JSON.stringify({ url: value, enabled: active }), { mode: 0o600, flag: 'wx' });
                fs.renameSync(temp, this.#file);
            } finally {
                fs.rmSync(temp, { force: true });
            }
        } else {
            fs.rmSync(this.#file, { force: true });
        }
        this.#value = value;
        this.#enabled = active;
    }

    async requireTunnel() {
        if (!this.#enabled) return;
        this.#checking ??= checkTunnel(this.#value)
            .catch(() => { throw tunnelError(); })
            .finally(() => { this.#checking = null; });
        await this.#checking;
    }

    env() {
        if (!this.#value) return {};
        const env = {};
        for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'GRPC_PROXY']) {
            env[key] = env[key.toLowerCase()] = this.#enabled ? this.#value : '';
        }
        env.no_proxy = env.NO_PROXY = env.no_grpc_proxy = env.NO_GRPC_PROXY = 'localhost,127.0.0.1,::1';
        return env;
    }
}

// 只允许清理应用管理的两个固定子目录，禁止递归删除自定义 HOME。
export async function cleanAccountDirs(dataDir, homeDir, workspaceDir) {
    const root = path.resolve(dataDir);
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    const home = path.join(root, 'acp-home');
    const workspace = path.join(root, 'acp-workspace');
    if (homeDir !== home || path.resolve(workspaceDir) !== workspace || fs.lstatSync(root).isSymbolicLink()) {
        throw new Error('ACP 目录不符合隔离要求');
    }
    for (const dir of [home, workspace]) {
        const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('ACP 目录异常');
    }
    for (const dir of [home, workspace]) {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    // 同时删除写入期间崩溃留下的临时文件，只匹配本应用使用的命名格式。
    const accountFile = /^acp-(?:sessions|usage-ledger)\.json(?:\.(?:\d+(?:\.\d+)?|[a-f0-9-]{36})\.tmp)?$/i;
    for (const name of await fs.promises.readdir(root)) {
        if (!accountFile.test(name)) continue;
        await fs.promises.rm(path.join(root, name), { force: true });
    }
}

export async function waitForExit(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode != null) return;
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.off('exit', done);
            reject(new Error('旧 ACP 进程尚未退出，请稍后重试'));
        }, 5000);
        function done() {
            clearTimeout(timer);
            resolve();
        }
        child.once('exit', done);
    });
}
