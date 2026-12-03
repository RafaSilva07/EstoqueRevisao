import { DataSource } from 'typeorm';
import { SystemLogEntity } from './entities/system-log.entity';
import { SystemLogsRepository } from './system-logs.repository';

function fixture(): {
  repository: SystemLogsRepository;
  dataSource: { isInitialized: boolean };
  load: jest.Mock<Promise<[SystemLogEntity[], number]>>;
} {
  const load = jest.fn<Promise<[SystemLogEntity[], number]>, []>().mockResolvedValue([[], 0]);
  const builder = {
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: load,
  };
  const getRepository = jest.fn().mockReturnValue({
    createQueryBuilder: jest.fn().mockReturnValue(builder),
    save: jest.fn().mockResolvedValue(undefined),
  });
  const dataSource = { isInitialized: true, getRepository };
  return { dataSource, load, repository: new SystemLogsRepository(dataSource as unknown as DataSource) };
}

const query = { page: 1, limit: 15 };
function log(suffix: string): SystemLogEntity {
  const entry = new SystemLogEntity();
  entry.level = 'ERROR';
  entry.id = `00000000-0000-0000-0000-00000000000${suffix}`;
  entry.timestamp = new Date('2026-12-03T00:00:00Z');
  return entry;
}

describe('Cache e ordenação da listagem de logs', () => {
  afterEach(() => jest.useRealTimers());

  it('reusa uma consulta idêntica por três segundos e separa filtro e página', async () => {
    jest.useFakeTimers();
    const { repository, load } = fixture();
    await repository.findAndCount(query);
    await repository.findAndCount(query);
    expect(load).toHaveBeenCalledTimes(1);
    await repository.findAndCount({ ...query, page: 2 });
    await repository.findAndCount({ ...query, level: 'ERROR' });
    expect(load).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(3000);
    await repository.findAndCount(query);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('invalida após gravação e descarta a leitura iniciada antes da gravação', async () => {
    const { repository, load } = fixture();
    await repository.findAndCount(query);
    let resolve!: (page: [SystemLogEntity[], number]) => void;
    load.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const other = { ...query, page: 2 };
    const pending = repository.findAndCount(other);
    await repository.save(log('1'));
    resolve([[], 0]);
    await pending;
    await repository.findAndCount(query);
    await repository.findAndCount(other);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('limita a quantidade de páginas armazenadas e ignora respostas acima de 64 KiB', async () => {
    const { repository, load } = fixture();
    for (let page = 1; page <= 33; page += 1) {
      await repository.findAndCount({ ...query, page });
    }
    await repository.findAndCount({ ...query, page: 33 });
    expect(load).toHaveBeenCalledTimes(33);
    await repository.findAndCount(query);
    expect(load).toHaveBeenCalledTimes(34);

    const item = log('1');
    item.description = 'x'.repeat(64 * 1024 + 1);
    load.mockResolvedValue([[item], 1]);
    const large = { ...query, page: 34 };
    await repository.findAndCount(large);
    await repository.findAndCount(large);
    expect(load).toHaveBeenCalledTimes(36);
  });

  it('ordena empates por id no fallback e volta ao banco sem reter a resposta de contingência', async () => {
    const { repository, dataSource, load } = fixture();
    dataSource.isInitialized = false;
    for (const suffix of ['3', '1', '2']) await repository.save(log(suffix));
    const [first, total] = await repository.findAndCount({ page: 1, limit: 2 });
    const [second] = await repository.findAndCount({ page: 2, limit: 2 });
    expect(total).toBe(3);
    expect(first.map((entry) => entry.id)).toEqual([log('3').id, log('2').id]);
    expect(second[0].id).toBe(log('1').id);
    dataSource.isInitialized = true;
    await expect(repository.findAndCount({ page: 1, limit: 2 })).resolves.toEqual([[], 0]);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
