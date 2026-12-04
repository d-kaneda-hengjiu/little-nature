import { describe, expect, it } from 'vitest';
import {
  COUNTS,
  CLEARANCE,
  SHRUB,
  TREE_ANCHORS,
  buildTree,
  canopyQuotas,
  placeRocks,
  placeShrubs,
  placeTrees,
  placeWithRejection,
  srgbHexToLinear,
  treeClearanceOk,
} from '../../src/math/floraPlacement';
import { mulberry32 } from '../../src/math/prng';
import { isVegetationAllowed } from '../../src/math/terrainHeight';

const expectRGB = (actual: readonly number[], expected: readonly number[]): void => {
  expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 3));
};

describe('floraPlacement unit checks', () => {
  // Requirements 2.8, 4.4: the fallback anchors must themselves pass every clearance.
  it('every unjittered tree anchor passes all land and corridor clearances', () => {
    expect(TREE_ANCHORS).toHaveLength(COUNTS.trees);
    for (const anchor of TREE_ANCHORS) {
      const tree = buildTree(anchor, () => 0.5);
      expect(tree.id).toBe(anchor.id);
      expect(isVegetationAllowed(tree.x, tree.z, CLEARANCE.tree)).toBe(true);
      expect(treeClearanceOk(tree), `anchor ${anchor.id}`).toBe(true);
    }
  });

  it('placeWithRejection throws an error naming the kind when every draw is rejected', () => {
    const reject = (): null => null;
    expect(() => placeWithRejection(5, 3, mulberry32(1), reject, 'shrub')).toThrow('placement: shrub attempt cap');
    expect(() => placeWithRejection(5, 3, mulberry32(1), reject)).toThrow('placement: instance attempt cap');
  });

  // Requirements 7.4, 14.9: fog color and shrub palette linearization.
  it('srgbHexToLinear converts the fog and shrub palette colors', () => {
    expectRGB(srgbHexToLinear(0xb9c9a8), [0.485, 0.584, 0.392]);
    expectRGB(srgbHexToLinear(0x34503a), [0.034, 0.08, 0.042]);
    expectRGB(srgbHexToLinear(0x5a7550), [0.102, 0.178, 0.08]);
  });

  // Requirement 14.8: quotas cover 20,000 tree cards plus 24 shrubs of 150.
  it('canopyQuotas sums to 23,600 with 24 shrub entries of 150', () => {
    const trees = placeTrees();
    const shrubs = placeShrubs(trees, placeRocks(trees));
    const quotas = canopyQuotas(trees, shrubs);
    const total = quotas.reduce((s, q) => s + q.quota, 0);
    expect(total).toBe(23600);
    expect(total).toBe(COUNTS.canopy.high);
    const shrubEntries = quotas.filter((q) => q.kind === 'shrub');
    expect(shrubEntries).toHaveLength(24);
    expect(shrubEntries.every((q) => q.quota === SHRUB.cardsPerShrub && q.quota === 150)).toBe(true);
    const treeTotal = quotas.filter((q) => q.kind === 'tree').reduce((s, q) => s + q.quota, 0);
    expect(treeTotal).toBe(COUNTS.treeCards);
    // Shrub entries come after all tree entries.
    expect(quotas.slice(-24).every((q) => q.kind === 'shrub')).toBe(true);
  });
});
