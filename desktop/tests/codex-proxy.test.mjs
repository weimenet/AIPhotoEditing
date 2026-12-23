// Use Windows PowerShell, as in the bundled launcher. No registry changes, tokens or Internet traffic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { promisify } from 'node:util';

const source = readFileSync(new URL('../installer/windows/codex-proxy.ps1', import.meta.url), 'utf8');
const windows = {skip:process.platform !== 'win32'};
async function run(code) {
  const command = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n" +
    "$ErrorActionPreference='Stop'\n" + source + '\n' + code;
  const {stdout} = await promisify(execFile)('powershell.exe',
    ['-NoLogo','-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:20000});
  return JSON.parse(stdout);
}

test('Codex resolves protocol-specific proxies, explicit overrides, bypass and PAC', windows, async () => {
  const routes = await run(`
    $opts=@{HttpsProxy='';HttpProxy='';AllProxy='';NoProxy='';Settings=@{}}
    $list=@(
      Get-AIPhotoProxyConfig @opts
      $opts.Settings=@{AutoConfigURL='http://example.invalid/test.pac'}
      Get-AIPhotoProxyConfig @opts
      $opts.Settings=@{ProxyEnable=1;ProxyServer='http=localhost:8811;https=localhost:8822'}
      Get-AIPhotoProxyConfig @opts
      $opts.HttpsProxy='http://localhost:9999'
      Get-AIPhotoProxyConfig @opts
      $opts.NoProxy='127.0.0.1,.openai.com'
      Test-AIPhotoProxy (Get-AIPhotoProxyConfig @opts)
      $opts.HttpsProxy='not a proxy'
      Get-AIPhotoProxyConfig @opts
      $opts.HttpsProxy='';$opts.NoProxy='';$opts.HttpProxy='127.0.0.1:8111'
      Get-AIPhotoProxyConfig @opts
      $opts.HttpProxy='';$opts.Settings=@{ProxyEnable=1;ProxyServer='127.0.0.1:7890'}
      Get-AIPhotoProxyConfig @opts
    )
    ConvertTo-Json -Compress -InputObject $list`);
  assert.equal(routes[0].status,'direct');
  assert.equal(routes[1].status,'pac');
  assert.equal(routes[2].https,'http://localhost:8822/');
  assert.equal(routes[2].http,'http://localhost:8811/');
  assert.equal(routes[3].https,'http://localhost:9999/');
  assert.equal(routes[3].source,'environment');
  assert.equal(routes[4].status,'bypass');
  assert.equal(routes[5].status,'invalid');
  assert.equal(routes[6].https,'http://127.0.0.1:8111/');
  assert.equal(routes[7].https,'http://127.0.0.1:7890/');
});

test('proxy probe verifies CONNECT, distinguishes refusal and auth, and redacts credentials', windows, async () => {
  const requests=[];
  const proxy=createServer(socket=>socket.once('data',chunk=>{
    const code=[200,407,403][requests.length];
    requests.push(chunk.toString());
    socket.end('HTTP/1.1 '+code+' Mock\r\n\r\n');
  }));
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const port=proxy.address().port;
  const config=`$route=Get-AIPhotoProxyConfig -HttpsProxy 'http://test:private@127.0.0.1:${port}' -HttpProxy '' -AllProxy '' -NoProxy '' -Settings @{}`;
  try {
    const reports=await run(config+'\n1..3 | ForEach-Object { Test-AIPhotoProxy $route } | ConvertTo-Json -Compress');
    assert.deepEqual(reports.map(x=>x.status),['tunnel','auth','rejected']);
    assert.deepEqual(Object.keys(reports[0]).sort(),['endpoint','source','status']);
    assert.equal(reports[0].endpoint,'127.0.0.1:'+port);
    assert.equal(requests.length,3);
    for(const request of requests)assert.equal(request,'CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n');
  } finally { await new Promise(resolve=>proxy.close(resolve)); }
  const closed=await run(config+'\nTest-AIPhotoProxy $route | ConvertTo-Json -Compress');
  assert.equal(closed.status,'unreachable');
});
