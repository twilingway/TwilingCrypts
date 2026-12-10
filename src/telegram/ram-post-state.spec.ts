import * as fs from 'fs';
import { RamPostState } from './ram-post-state';

describe('RAM-only bot post registry', () => {
  afterEach(() => jest.restoreAllMocks());

  it('refuses arbitrary paths and non-tmpfs storage', () => {
    const stat = jest
      .spyOn(fs, 'statfsSync')
      .mockReturnValue({ type: 0xef53 } as any);
    expect(() => new RamPostState('/tmp/posts.json')).toThrow('tmpfs');
    expect(stat).not.toHaveBeenCalled();
    expect(() => new RamPostState('/run/twilingcrypts-bot/posts.json')).toThrow(
      'tmpfs',
    );
  });

  it('writes a private temporary file and atomically replaces the registry', () => {
    jest.spyOn(fs, 'statfsSync').mockReturnValue({ type: 0x01021994 } as any);
    const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    const state = new RamPostState('/run/twilingcrypts-bot/posts.json');
    state.write({ version: 1 });
    expect(write).toHaveBeenCalledWith(
      expect.stringMatching(/\/run\/twilingcrypts-bot\/posts.json\.\d+\.tmp$/),
      '{"version":1}',
      { mode: 0o600 },
    );
    expect(rename).toHaveBeenCalledWith(
      write.mock.calls[0][0],
      '/run/twilingcrypts-bot/posts.json',
    );
  });

  it('distinguishes an empty first start from corrupted or oversized state', () => {
    jest.spyOn(fs, 'statfsSync').mockReturnValue({ type: 0x01021994 } as any);
    const stat = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error(), { code: 'ENOENT' });
    });
    const state = new RamPostState('/run/twilingcrypts-bot/posts.json');
    expect(state.read()).toBeUndefined();
    stat.mockReturnValue({ size: 10 } as any);
    jest.spyOn(fs, 'readFileSync').mockReturnValue('{broken');
    expect(() => state.read()).toThrow('could not be restored');
    stat.mockReturnValue({ size: 5 * 1024 * 1024 } as any);
    expect(() => state.read()).toThrow('could not be restored');
    const write = jest.spyOn(fs, 'writeFileSync');
    expect(() => state.write('x'.repeat(5 * 1024 * 1024))).toThrow(
      'memory limit',
    );
    expect(write).not.toHaveBeenCalled();
  });
});
