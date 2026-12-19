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
export class AcpProxy {
    #value = '';
    #file;
    constructor(dataDir) {
        this.#file = path.resolve(dataDir, 'acp-proxy.json');
        try {
            this.#value = normalizeProxy(JSON.parse(fs.readFileSync(this.#file, 'utf8')));
        } catch (error) {
            if (error.code !== 'ENOENT') throw new Error('ACP 代理配置读取失败');
        }
    }

    get protocol() {
        return this.#value.split(':')[0];
    }

    save(raw) {
        const value = normalizeProxy(raw);
        if (value) {
            fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
            const temp = this.#file + '.' + crypto.randomUUID();
            try {
                fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
                fs.renameSync(temp, this.#file);
            } finally {
                fs.rmSync(temp, { force: true });
            }
        } else {
            fs.rmSync(this.#file, { force: true });
        }
        this.#value = value;
    }

    env() {
        if (!this.#value) return {};
        const env = {};
        for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
            env[key] = env[key.toLowerCase()] = key === 'NO_PROXY' ? 'localhost,127.0.0.1,::1' : this.#value;
        }
        // 清除父进程可能携带的额外代理例外，避免覆盖用户的显式配置。
        env.no_grpc_proxy = env.NO_GRPC_PROXY = env.NO_PROXY;
        env.grpc_proxy = env.GRPC_PROXY = this.#value;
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
