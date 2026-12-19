// Linux/Docker integration test. No external network or account is required.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { AcpRuntimeBridge } from '../server-plugin/acp-runtime.mjs';

// Run as a child executable so the real spawn/execFile code supplies the environment.
async function mockCli() {
    const env = process.env;
    const proxy = new URL(env.HTTPS_PROXY);
    for (const key of ['http_proxy','HTTP_PROXY','https_proxy','ALL_PROXY','all_proxy']) {
        assert.equal(env[key], env.HTTPS_PROXY);
    }
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal(env.TMPDIR, path.join(env.HOME, '.tmp'));
    assert.equal(process.cwd(), path.resolve(env.HOME, '../acp-workspace'));
    assert.ok(!env.GOOGLE_APPLICATION_CREDENTIALS);
    const send = data => console.log(JSON.stringify(data));
    const connect = async phase => {
        const sock = net.connect(+proxy.port, proxy.hostname);
        await once(sock, 'connect');
        const host = phase + '.invalid';
        if (proxy.protocol === 'http:') {
            sock.write('CONNECT ' + host + ':443 HTTP/1.1\r\n\r\n');
        } else {
            sock.write(Buffer.from([5, 1, 0]));
            const [reply] = await once(sock, 'data');
            assert.equal(reply[1], 0);
            sock.write(Buffer.concat([Buffer.from([5,1,0,3,host.length]),Buffer.from(host),Buffer.from([1,187])]));
        }
        sock.resume();
        await once(sock, 'end');
    };
    if (process.argv[2] === 'usage') {
        assert.equal(process.argv[3], '--json');
        await connect('quota');
        send({ command: { data: { groups: [{name:'test',buckets:[]}] } } });
        return;
    }
    const input = readline.createInterface({input: process.stdin});
    if (process.argv.includes('--login')) {
        console.log('https://accounts.google.com/mock');
        await once(input, 'line');
        await connect('code');
        input.close();
        return;
    }
    for await (const line of input) {
        const {id, method, params} = JSON.parse(line);
        let result = {};
        if (method === 'initialize') result = { protocolVersion:1, authMethods:[{id:'oauth-personal'}] };
        if (method === 'authenticate') await connect('login');
        if (method === 'session/new') result = {
            sessionId: 'test-session', models: { currentModelId:'test', availableModels:[{modelId:'test',name:'test'}] }
        };
        if (method === 'session/prompt') {
            await connect('chat');
            send({jsonrpc:'2.0',method:'session/update',params:{sessionId:params.sessionId,
                update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'测试成功'}}}});
            result = {stopReason:'end_turn',usage:{inputTokens:10,outputTokens:2}};
        }
        send({jsonrpc:'2.0',id,result});
    }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-routing-'));
const binary = path.join(root,'agy.mjs');

fs.writeFileSync(binary, '#!/usr/bin/env node\n' +
    "import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path'; import readline from 'node:readline'; import {once} from 'node:events'; import assert from 'node:assert/strict';\n" +
    mockCli.toString() + '\nawait mockCli();\n', {mode:0o700});
process.env.NO_PROXY = '*';
process.env.GOOGLE_APPLICATION_CREDENTIALS = '/not-an-account';
const dataDir = path.join(root, 'user');
const homeDir = path.join(dataDir, 'acp-home');
const options = {binary, dataDir, homeDir, managedAccount:true, log:()=>{}};
const bridge = new AcpRuntimeBridge(options);
try {
    for (const protocol of ['http','socks5']) {
        const hits = [];
        const server = net.createServer(socket => {
            socket.once('data', buf => {
                if (protocol === 'http') {
                    hits.push(buf.toString().split(' ')[1].split(':')[0]);
                    socket.end('HTTP/1.1 200 OK\r\n\r\n');
                } else {
                    assert.equal(buf[0], 5);
                    socket.write(Buffer.from([5,0]));
                    socket.once('data', req => {
                        hits.push(req.subarray(5,5+req[4]).toString());
                        socket.end(Buffer.from([5,0,0,1,127,0,0,1,0,0]));
                    });
                }
            });
        });
        server.listen(0,'127.0.0.1');
        await once(server, 'listening');
        try {
            await bridge.setProxy(protocol + '://127.0.0.1:' + server.address().port);
            await bridge.authenticate();
            const response = await bridge.runChatTurn({model:'test',messages:[{role:'user',content:'hello'}]});
            assert.ok(response.content.includes('测试成功'));
            const status = await bridge.getStatus({includeQuota:true,forceQuota:true});
            assert.equal(status.quotaSource, 'agy-usage-cli');
            const old = ['acp-sessions.json.12.tmp','acp-usage-ledger.json.12.123.tmp','acp-home/.tmp/old','acp-workspace/old'];
            for (const p of old) fs.writeFileSync(path.join(dataDir,p), 'old');
            const step = await bridge.authenticate({forceCodeFlow:true});
            for (const p of old) assert.equal(fs.existsSync(path.join(dataDir,p)), false);
            assert.equal(bridge.sessions.size, 0);
            assert.equal(bridge.cachedQuota, null);
            await assert.rejects(bridge.completeInteractiveLogin({codeOrUrl:'test'}), {statusCode:400});
            await bridge.completeInteractiveLogin({loginSessionId:step.loginSessionId,codeOrUrl:'test'});
            assert.deepEqual(hits, ['login.invalid','chat.invalid','quota.invalid','code.invalid']);
            console.log(protocol, hits.join(' '), 'OK');
        } finally { server.close(); }
    }
    fs.writeFileSync(path.join(dataDir,'acp-reset.pending'),'');
    const restarted = new AcpRuntimeBridge(options);
    await assert.rejects(restarted.ensureConnected(), /清理未完成/);
    assert.equal(await restarted._probeQuotaSummary({force:true}), null);
    assert.equal(restarted.child, null);
    console.log('Interrupted cleanup blocked OK');
} finally {
    await bridge.dispose();
    fs.rmSync(root,{recursive:true,force:true});
}
