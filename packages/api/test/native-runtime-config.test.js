import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveBoundAccountRefForCat } from '../dist/config/cat-account-binding.js';
import { getCatEffort, loadCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { getCatModel } from '../dist/config/cat-models.js';

const base = catRegistry.tryGet('opus').config;
const native = {
  ...base,
  id: 'native-tool-fixture',
  clientId: 'anthropic',
  configurationSource: 'native_tool',
  defaultModel: '',
  accountRef: 'legacy-kitcoding',
  cli: { command: 'claude', outputFormat: 'stream-json' },
};
catRegistry.register('native-tool-fixture', native);

describe('native role configuration', () => {
  it('reads a legacy native Codex priority preference without forwarding CLI overrides to App Server', async () => {
    const { projectNativeLaunch } = await import(
      '../dist/domains/plugin/declared/agent-adapter/launch/project-agent-native-launch.js'
    );
    const cfg = structuredClone(loadCatConfig());
    const breed = cfg.breeds.find((item) => item.catId === 'codex');
    const variant = breed.variants.find((item) => item.id === breed.defaultVariantId);
    Object.assign(variant, {
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      cli: { command: 'codex', outputFormat: 'json', effort: 'max' },
      cliConfigArgs: ['service_tier="priority"'],
    });
    delete variant.accountRef;
    const project = () => toAllCatConfigs(cfg).codex;
    const unsupported = (role) =>
      projectNativeLaunch(role.id, {
        codexOrdinaryNativeProfile: { captured: true },
        cliConfigArgs: role.cliConfigArgs,
      }).unsupportedFeatures;
    const role = project();
    assert.equal(unsupported(role), false);
    assert.equal(role.cli.serviceTier, 'fast');
    assert.equal(role.cli.effort, 'max');
    assert.equal(variant.cli.serviceTier, undefined);
    assert.deepEqual(variant.cliConfigArgs, ['service_tier="priority"']);
    variant.cli.serviceTier = 'standard';
    assert.equal(project().cli.serviceTier, 'standard');
    assert.equal(unsupported(project()), true, 'a conflicting priority override must not be silently discarded');
    variant.cli.serviceTier = 'fast';
    assert.equal(unsupported(project()), false);
    variant.cliConfigArgs.push('hooks={}');
    assert.equal(unsupported(project()), true);
    variant.cliConfigArgs.pop();
    for (const override of [
      { clientId: 'anthropic' },
      { accountRef: 'managed' },
      { agentProvider: 'plugin:other/adapter' },
      { configurationSource: 'managed_account' },
    ]) {
      const saved = structuredClone(variant);
      Object.assign(variant, override);
      assert.deepEqual(project().cliConfigArgs, variant.cliConfigArgs);
      for (const key of Object.keys(override)) {
        if (Object.hasOwn(saved, key)) variant[key] = saved[key];
        else delete variant[key];
      }
    }
    variant.carrier = 'cli';
    assert.deepEqual(project().cliConfigArgs, variant.cliConfigArgs);
  });
  it('does not backfill a role model from legacy app environment', () => {
    const saved = process.env.CAT_NATIVE_TOOL_FIXTURE_MODEL;
    process.env.CAT_NATIVE_TOOL_FIXTURE_MODEL = 'legacy-forced-model';
    try {
      assert.equal(getCatModel('native-tool-fixture'), '');
    } finally {
      if (saved === undefined) delete process.env.CAT_NATIVE_TOOL_FIXTURE_MODEL;
      else process.env.CAT_NATIVE_TOOL_FIXTURE_MODEL = saved;
    }
  });
  it('preserves an explicit account independently from native model inheritance', () => {
    assert.equal(resolveBoundAccountRefForCat('', native.id, native), 'legacy-kitcoding');
  });
  it('omits the app effort default in native mode', () => {
    const cfg = structuredClone(loadCatConfig());
    const variant = cfg.breeds[0].variants[0];
    variant.configurationSource = 'native_tool';
    delete variant.cli.effort;
    assert.equal(getCatEffort(variant.catId ?? cfg.breeds[0].catId, cfg), '');
  });
  it('preserves native source through the catalog projection', () => {
    const cfg = structuredClone(loadCatConfig());
    cfg.breeds[0].variants[0].configurationSource = 'native_tool';
    const configs = Object.values(toAllCatConfigs(cfg));
    assert.equal(configs[0].configurationSource, 'native_tool');
  });
  it('keeps independent explicit native model and effort overrides', () => {
    const cfg = structuredClone(loadCatConfig());
    const variant = cfg.breeds[0].variants[0];
    variant.configurationSource = 'native_tool';
    variant.cli.effort = 'low';
    assert.equal(getCatEffort(variant.catId ?? cfg.breeds[0].catId, cfg), 'low');
  });
});
