import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRequestableResourcePresets } from '@hellodeploy/contracts';

const keys = (presets) => presets.map((preset) => preset.key);

describe('getRequestableResourcePresets', () => {
  it('offers only sizes larger than the default', () => {
    assert.deepEqual(
      keys(
        getRequestableResourcePresets(
          { memoryMb: 256, cpuCores: 0.25 },
          { memoryMb: 2048, cpuCores: 2 },
        ),
      ),
      ['MEDIUM', 'LARGE', 'XL'],
    );
  });

  it('hides sizes above the operator ceiling', () => {
    assert.deepEqual(
      keys(
        getRequestableResourcePresets(
          { memoryMb: 256, cpuCores: 0.25 },
          { memoryMb: 1024, cpuCores: 1 },
        ),
      ),
      ['MEDIUM', 'LARGE'],
    );
  });

  it('hides a size that would cut CPU even if it adds memory', () => {
    assert.deepEqual(
      keys(
        getRequestableResourcePresets(
          { memoryMb: 256, cpuCores: 1 },
          { memoryMb: 2048, cpuCores: 2 },
        ),
      ),
      ['LARGE', 'XL'],
    );
  });
});
