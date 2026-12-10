import { ChartRefreshService } from './chart-refresh.service';

describe('chart auto refresh', () => {
  function setup() {
    const row = {
      chatId: 1,
      messageId: 10,
      revision: 1,
      instrument: { provider: 'bybit', market: 'spot', ticker: 'BTCUSDT' },
      timeframe: '5m',
      imageCreatedAt: 1000,
      barTime: 0,
      paused: false,
    };
    const charts = {
      get: jest.fn().mockResolvedValue({
        png: Buffer.from('png'),
        caption: 'BTC',
        createdAt: 400000,
        barTime: 300,
      }),
    };
    const posts = {
      listCharts: jest.fn(() => [
        { ...row, instrument: { ...row.instrument } },
      ]),
      current: jest.fn(() => ({ chart: row })),
      updateChart: jest.fn().mockResolvedValue(true),
    };
    return {
      row,
      charts,
      posts,
      service: new ChartRefreshService(
        charts as any,
        posts as any,
        { telegram: {} } as any,
      ),
    };
  }
  it('updates the same photo on a new native bar', async () => {
    const { posts, service } = setup();
    await service.refresh();
    expect(posts.updateChart).toHaveBeenCalledTimes(1);
    expect(posts.updateChart.mock.calls[0][3]).toEqual({
      messageId: 10,
      revision: 1,
    });
  });
  it('does not upload unchanged bars or paused charts', async () => {
    const { row, charts, posts, service } = setup();
    charts.get.mockResolvedValue({
      png: Buffer.from('png'),
      caption: 'BTC',
      createdAt: 400000,
      barTime: 0,
    });
    await service.refresh();
    row.paused = true;
    await service.refresh();
    expect(posts.updateChart).not.toHaveBeenCalled();
    expect(charts.get).toHaveBeenCalledTimes(1);
  });
  it('rechecks the selected timeframe before publishing a delayed refresh', async () => {
    const { posts, row, service } = setup();
    await service.refresh();
    const check = posts.updateChart.mock.calls[0][4] as () => boolean;
    expect(check()).toBe(true);
    row.timeframe = '1h';
    expect(check()).toBe(false);
  });
});
