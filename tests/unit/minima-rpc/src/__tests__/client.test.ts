import { buildCommandString, postCommand } from '../transport';
import {
  MINIMA_COMMAND_NAMES,
  MINIMA_COMMAND_PARAMS,
  type MinimaCommandParam,
} from '../commands.generated';
import { createMinimaRpcClient } from '../client';
import { MinimaRpcError } from '../types';
import { postCommandRaw, isRawHttpAvailable } from '../raw-http';

jest.mock('../raw-http', () => ({
  isRawHttpAvailable: jest.fn(() => true),
  postCommandRaw: jest.fn(),
}));

describe('buildCommandString', () => {
  it('status — no params', () => {
    expect(buildCommandString('status')).toBe('status');
  });

  it('balance — address only', () => {
    expect(buildCommandString('balance', { address: 'Mx123' })).toBe('balance address:Mx123');
  });

  it('balance — megammr + tokendetails (Gap 1 fix)', () => {
    expect(
      buildCommandString('balance', { address: 'Mx123', megammr: true, tokendetails: true }),
    ).toBe('balance address:Mx123 megammr:true tokendetails:true');
  });

  it('coins — megammr param (Gap 1 fix)', () => {
    expect(buildCommandString('coins', { address: 'Mx123', megammr: true })).toBe(
      'coins address:Mx123 megammr:true',
    );
  });

  it('send — state + storestate go through the generated schema', () => {
    expect(
      buildCommandString('send', {
        address: 'Mx1',
        amount: '1',
        state: { 0: '0xAA', 1: '0xBB' },
        storestate: false,
      }),
    ).toBe(
      'send address:Mx1 amount:1 state:{"0":"0xAA","1":"0xBB"} storestate:false',
    );
  });

  it('send — unknown params are rejected (no silent divergence)', () => {
    expect(() =>
      buildCommandString('send', { address: 'Mx1', amount: '1', nope: 'x' }),
    ).toThrow(/Unknown parameter nope/);
  });

  it('sendfrom — state, privatekey and keyuses go through the schema', () => {
    expect(
      buildCommandString('sendfrom', {
        fromaddress: 'MxFrom',
        address: 'MxTo',
        amount: '1',
        tokenid: '0x00',
        state: { 0: '0xAA' },
        script: 'RETURN',
        privatekey: '0xPK',
        keyuses: 10,
      }),
    ).toBe(
      'sendfrom fromaddress:MxFrom address:MxTo amount:1 tokenid:0x00 state:{"0":"0xAA"} script:RETURN privatekey:0xPK keyuses:10',
    );
  });

  it('sendnosign — state goes through the schema', () => {
    expect(
      buildCommandString('sendnosign', {
        address: 'Mx1',
        amount: '1',
        state: { 0: '0xAA' },
      }),
    ).toBe('sendnosign address:Mx1 amount:1 state:{"0":"0xAA"}');
  });

  it('txnpost — mine + txndelete + burn (Gap 1 fix)', () => {
    expect(
      buildCommandString('txnpost', {
        id: 'tx1',
        auto: false,
        mine: true,
        txndelete: true,
        burn: '0.001',
      }),
    ).toBe('txnpost id:tx1 auto:false burn:0.001 mine:true txndelete:true');
  });

  it('txnlist — id + transactiononly (Gap 1 fix)', () => {
    expect(buildCommandString('txnlist', { id: 'tx1', transactiononly: true })).toBe(
      'txnlist id:tx1 transactiononly:true',
    );
  });

  it('txnimport — data + id (Gap 1 fix)', () => {
    expect(buildCommandString('txnimport', { data: '0xABCD', id: 'imp1' })).toBe(
      'txnimport id:imp1 data:0xABCD',
    );
  });

  it('balance — tokenid, confirmations, tokendetails and simple', () => {
    expect(
      buildCommandString('balance', {
        address: 'Mx1',
        tokenid: '0x01',
        confirmations: 3,
        megammr: true,
        tokendetails: true,
        simple: true,
      }),
    ).toBe(
      'balance address:Mx1 tokenid:0x01 confirmations:3 megammr:true tokendetails:true simple:true',
    );
  });

  it('coins — checkmempool, order and depth', () => {
    expect(
      buildCommandString('coins', {
        address: 'Mx1',
        checkmempool: true,
        order: 'asc',
        depth: 5,
      }),
    ).toBe('coins address:Mx1 checkmempool:true order:asc depth:5');
  });

  it('history — depth and where; address is not a node parameter', () => {
    expect(
      buildCommandString('history', {
        action: 'list',
        relevant: false,
        depth: 10,
        where: 'isblock=1',
      }),
    ).toBe('history action:list relevant:false depth:10 where:isblock=1');
    expect(() => buildCommandString('history', { address: 'Mx1' })).toThrow(
      /Unknown parameter address/,
    );
  });

  it('newaddress — modifier only, not the help-text phrase', () => {
    expect(buildCommandString('newaddress', { modifier: 'abc' })).toBe(
      'newaddress modifier:abc',
    );
    expect(() =>
      buildCommandString('newaddress', { 'not a default change address': 'x' }),
    ).toThrow(/Unknown parameter/);
  });

  it('webhooks — enable and filter', () => {
    expect(
      buildCommandString('webhooks', {
        action: 'add',
        hook: 'https://example.com/hook',
        enable: true,
        filter: 'NEWBLOCK',
      }),
    ).toBe('webhooks action:add hook:https://example.com/hook enable:true filter:NEWBLOCK');
  });

  it('txnsign — privatekey and keyuses', () => {
    expect(
      buildCommandString('txnsign', {
        id: 'tx1',
        publickey: '0xPK',
        privatekey: '0xSK',
        keyuses: 10,
      }),
    ).toBe('txnsign id:tx1 publickey:0xPK privatekey:0xSK keyuses:10');
  });

  it('txnexport — file and showtxn', () => {
    expect(
      buildCommandString('txnexport', { id: 'tx1', file: 'out.txn', showtxn: true }),
    ).toBe('txnexport id:tx1 file:out.txn showtxn:true');
  });

  it('txninput — coindata and scriptmmr', () => {
    expect(
      buildCommandString('txninput', {
        id: 'tx1',
        coinid: '0xC',
        coindata: '0xD',
        scriptmmr: true,
      }),
    ).toBe('txninput id:tx1 coinid:0xC coindata:0xD scriptmmr:true');
  });

  it('txnscript — auto and scripts', () => {
    expect(
      buildCommandString('txnscript', {
        id: 'tx1',
        auto: false,
        scripts: { 0: 'RETURN' },
      }),
    ).toBe('txnscript id:tx1 auto:false scripts:{"0":"RETURN"}');
  });

  it('txnclear — scripts, mmr and signatures', () => {
    expect(
      buildCommandString('txnclear', {
        id: 'tx1',
        scripts: true,
        mmr: true,
        signatures: true,
      }),
    ).toBe('txnclear id:tx1 scripts:true mmr:true signatures:true');
  });

  it('coincheck — data only', () => {
    expect(buildCommandString('coincheck', { data: '0xCOIN' })).toBe(
      'coincheck data:0xCOIN',
    );
    expect(() => buildCommandString('coincheck', { coinid: '0xC' })).toThrow(
      /Unknown parameter coinid/,
    );
  });

  it('sendnosign — coinage and dryrun', () => {
    expect(
      buildCommandString('sendnosign', {
        address: 'Mx1',
        amount: '1',
        coinage: '5',
        dryrun: true,
      }),
    ).toBe('sendnosign address:Mx1 amount:1 coinage:5 dryrun:true');
  });

  it('sendsign — password', () => {
    expect(
      buildCommandString('sendsign', { file: 'tx.txn', password: 'pw' }),
    ).toBe('sendsign file:tx.txn password:pw');
  });

  it('txnaddamount — fromaddress and storestate', () => {
    expect(
      buildCommandString('txnaddamount', {
        id: 'tx1',
        amount: '1',
        fromaddress: 'Mx1',
        storestate: false,
      }),
    ).toBe('txnaddamount id:tx1 amount:1 fromaddress:Mx1 storestate:false');
  });

  it('getaddress — no params (Gap 2 explicit)', () => {
    expect(buildCommandString('getaddress')).toBe('getaddress');
  });

  it('txnbasics — id (Gap 2 explicit)', () => {
    expect(buildCommandString('txnbasics', { id: 'tx1' })).toBe('txnbasics id:tx1');
  });

  it('megammr — no params (Gap 2 explicit)', () => {
    expect(buildCommandString('megammr')).toBe('megammr');
  });

  it('coinexport — coinid (Gap 2 explicit)', () => {
    expect(buildCommandString('coinexport', { coinid: '0xCOIN' })).toBe('coinexport coinid:0xCOIN');
  });

  it('verify — publickey + data + signature (Gap 2 explicit)', () => {
    expect(
      buildCommandString('verify', { publickey: 'PK', data: 'DATA', signature: 'SIG' }),
    ).toBe('verify publickey:PK data:DATA signature:SIG');
  });

  it('webhooks action:list — no URL sanitiser issue (Gap 2 fix)', () => {
    expect(buildCommandString('webhooks', { action: 'list' })).toBe('webhooks action:list');
  });

  it('webhooks action:add with URL value (Gap 2 fix)', () => {
    expect(
      buildCommandString('webhooks', {
        action: 'add',
        hook: 'https://example.com/hook',
        filter: 'NEWTXPOW',
      }),
    ).toBe('webhooks action:add hook:https://example.com/hook filter:NEWTXPOW');
  });

  it('getmmrproof — coinid', () => {
    expect(buildCommandString('getmmrproof', { coinid: '0xCOIN' })).toBe(
      'getmmrproof coinid:0xCOIN',
    );
  });

  it('getchaintip — no params', () => {
    expect(buildCommandString('getchaintip')).toBe('getchaintip');
  });

  it('passthrough — unknown command with simple params', () => {
    expect(buildCommandString('debuglogs', { level: 'verbose' })).toBe('debuglogs level:verbose');
  });

  it('passthrough — rejects command with injection chars', () => {
    expect(() => buildCommandString('bad;cmd')).toThrow(MinimaRpcError);
  });

  it('rejects a param value containing a space (AUD-010)', () => {
    expect(() =>
      buildCommandString('balance', { address: 'x megammr:true' }),
    ).toThrow(MinimaRpcError);
  });

  it('rejects a passthrough param value containing a space', () => {
    expect(() =>
      buildCommandString('debuglogs', { level: 'verbose extra' }),
    ).toThrow(MinimaRpcError);
  });

  it('covers the full generated node command set (124 commands)', () => {
    expect(MINIMA_COMMAND_NAMES).toHaveLength(124);
    for (const name of MINIMA_COMMAND_NAMES) {
      const specs = MINIMA_COMMAND_PARAMS[
        name as keyof typeof MINIMA_COMMAND_PARAMS
      ] as readonly MinimaCommandParam[];
      const params: Record<string, unknown> = {};
      for (const spec of specs) {
        if (!spec.required) continue;
        params[spec.name] = spec.enum?.[0] ?? sampleValue(spec.type);
      }
      const command = buildCommandString(name, params);
      expect(command.split(' ')[0]).toBe(name);
    }
  });

  it('builds newer commands with schema order and coercion', () => {
    expect(
      buildCommandString('webhooks', {
        action: 'add',
        hook: 'https://example.test/hook',
        enable: true,
      }),
    ).toBe('webhooks action:add hook:https://example.test/hook enable:true');
    expect(buildCommandString('txnaddamount', { id: 'tx1', amount: 1000 })).toBe(
      'txnaddamount id:tx1 amount:1000',
    );
    expect(buildCommandString('coinexport', { coinid: '0x123' })).toBe(
      'coinexport coinid:0x123',
    );
  });

  it('rejects missing, unknown and invalid enum params for known commands', () => {
    expect(() => buildCommandString('coinexport')).toThrow(/Missing required parameter coinid/);
    expect(() => buildCommandString('txnaddamount', { nope: 'x' })).toThrow(
      /Unknown parameter nope/,
    );
    expect(() => buildCommandString('webhooks', { action: 'invalid' })).toThrow(
      /must be one of list, add, remove, clear/,
    );
  });

  it('allows a multi-KB TxPoW data payload', () => {
    const data = `0x${'ab'.repeat(4096)}`;
    expect(buildCommandString('txnminepost', { data })).toBe(`txnminepost data:${data}`);
  });
});

function sampleValue(type: string): unknown {
  switch (type) {
    case 'boolean':
      return true;
    case 'number':
      return 1;
    case 'object':
      return { ok: true };
    case 'array':
      return ['x'];
    default:
      return 'x';
  }
}

describe('createMinimaRpcClient — fetch mocking', () => {
  const config = { host: '127.0.0.1', port: 9005, password: 'testpw' };

  function mockFetch(responseData: unknown, ok = true, status = 200) {
    global.fetch = jest.fn().mockResolvedValue({
      ok,
      status,
      text: () =>
        Promise.resolve(
          JSON.stringify({ command: 'test', status: true, pending: false, response: responseData }),
        ),
    }) as unknown as typeof fetch;
  }

  afterEach(() => jest.restoreAllMocks());

  it('status() calls fetch with correct body', async () => {
    mockFetch({ version: '1.0' });
    const client = createMinimaRpcClient(config);
    const result = await client.status();
    expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBe('status');
    expect((result as { version: string }).version).toBe('1.0');
  });

  it('balance() with megammr sends correct command', async () => {
    mockFetch([]);
    const client = createMinimaRpcClient(config);
    await client.balance({ address: 'Mx1', megammr: true });
    expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBe(
      'balance address:Mx1 megammr:true',
    );
  });

  it('burn() sends no params', async () => {
    mockFetch({});
    const client = createMinimaRpcClient(config);
    await client.burn();
    expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBe('burn');
  });

  it('coinCheck() sends data, not coinid', async () => {
    mockFetch({ found: true, spent: false });
    const client = createMinimaRpcClient(config);
    await client.coinCheck('0xPROOF');
    expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBe('coincheck data:0xPROOF');
  });

  it('send() includes state and storestate in the request body', async () => {
    mockFetch({ txpowid: '0xTX' });
    const client = createMinimaRpcClient(config);
    await client.send({
      address: 'Mx1',
      amount: '1',
      state: { 0: '0xAA' },
      storestate: false,
    });
    expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBe(
      'send address:Mx1 amount:1 state:{"0":"0xAA"} storestate:false',
    );
  });

  it('txnImport() with id sends correct command', async () => {
    mockFetch(null);
    const client = createMinimaRpcClient(config);
    await client.txnImport('0xHEX', 'lease-1');
    expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBe(
      'txnimport id:lease-1 data:0xHEX',
    );
  });

  it('webhooks() list does not throw on URL values', async () => {
    mockFetch([{ hook: 'https://example.com/hook', filter: 'NEWTXPOW' }]);
    const client = createMinimaRpcClient(config);
    const result = await client.webhooks('list');
    expect(Array.isArray(result)).toBe(true);
  });

  it('sends Authorization: Basic base64(minima:password) by default', async () => {
    mockFetch({ version: '1.0' });
    const client = createMinimaRpcClient({ host: '127.0.0.1', port: 9005, password: 'totem-secret' });
    await client.status();
    const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers as Record<string, string>;
    const expected = Buffer.from('minima:totem-secret').toString('base64');
    expect(headers['Authorization']).toBe(`Basic ${expected}`);
  });

  it('honours a custom username', async () => {
    mockFetch({ version: '1.0' });
    const client = createMinimaRpcClient({
      host: '127.0.0.1',
      port: 9005,
      username: 'admin',
      password: 'pw',
    });
    await client.status();
    const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers as Record<string, string>;
    const expected = Buffer.from('admin:pw').toString('base64');
    expect(headers['Authorization']).toBe(`Basic ${expected}`);
  });

  it('throws MinimaRpcError on HTTP 401', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401, text: () => Promise.resolve('') }) as unknown as typeof fetch;
    const client = createMinimaRpcClient(config);
    await expect(client.status()).rejects.toThrow(MinimaRpcError);
  });

  it('throws MinimaRpcError when Minima status:false', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ command: 'status', status: false, pending: false, error: 'node locked' })),
    }) as unknown as typeof fetch;
    const client = createMinimaRpcClient(config);
    await expect(client.status()).rejects.toThrow('node locked');
  });
});

describe('postCommand — retry/fallback policy (AUD-011)', () => {
  const config = { host: '127.0.0.1', port: 9005, password: 'testpw' };

  afterEach(() => {
    jest.clearAllMocks();
    (isRawHttpAvailable as jest.Mock).mockReturnValue(true);
  });

  it('non-retryable network failure does not retry or use raw fallback', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new TypeError('network error')) as unknown as typeof fetch;
    (postCommandRaw as jest.Mock).mockResolvedValue({
      statusCode: 200,
      headers: {},
      bodyText: JSON.stringify({ command: 'send', status: true, pending: false, response: {} }),
    });

    await expect(postCommand(config, 'send address:Mx1 amount:1')).rejects.toThrow(MinimaRpcError);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(postCommandRaw).not.toHaveBeenCalled();
  });

  it('retryable network failure retries then falls back to raw transport', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new TypeError('network error')) as unknown as typeof fetch;
    (postCommandRaw as jest.Mock).mockResolvedValue({
      statusCode: 200,
      headers: {},
      bodyText: JSON.stringify({ command: 'status', status: true, pending: false, response: { ok: true } }),
    });

    const result = await postCommand(
      { ...config, maxRetries: 1 },
      'status',
      { retryable: true },
    );
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(postCommandRaw).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true });
  });
});

describe('probeDeterministicAddress (CAN-005)', () => {
  const config = { host: '127.0.0.1', port: 9002, password: 'pw' };

  function fetchAddress(address: string) {
    return {
      ok: true,
      status: 200,
      text: () =>
        Promise.resolve(
          JSON.stringify({ command: 'newaddress', status: true, pending: false, response: { address } }),
        ),
    };
  }

  afterEach(() => jest.restoreAllMocks());

  it('reports supported when the node returns the same address twice', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce(fetchAddress('MxSAME'))
      .mockResolvedValueOnce(fetchAddress('MxSAME')) as unknown as typeof fetch;
    const probe = await createMinimaRpcClient(config).probeDeterministicAddress('totem');
    expect(probe.supported).toBe(true);
    expect(probe.addresses).toEqual(['MxSAME', 'MxSAME']);
  });

  it('reports unsupported when the node returns different addresses (modifier ignored)', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce(fetchAddress('MxA'))
      .mockResolvedValueOnce(fetchAddress('MxB')) as unknown as typeof fetch;
    const probe = await createMinimaRpcClient(config).probeDeterministicAddress('totem');
    expect(probe.supported).toBe(false);
    expect(probe.addresses).toEqual(['MxA', 'MxB']);
    expect(probe.reason).toMatch(/modifier/);
  });

  it('reports unsupported when the command is unavailable', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('unknown command')) as unknown as typeof fetch;
    const probe = await createMinimaRpcClient(config).probeDeterministicAddress('totem');
    expect(probe.supported).toBe(false);
    expect(probe.reason).toMatch(/newaddress/);
  });
});
