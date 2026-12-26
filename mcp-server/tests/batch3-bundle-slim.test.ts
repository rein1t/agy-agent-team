import { posix } from 'node:path';
import { Script } from 'node:vm';
import { build, transform, type BuildOptions, type BuildResult } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

type Options = { optimize?: boolean; metafile?: boolean };
type UiOutput = { browser: BuildResult; css: { code: string }; html: string };
type BuildScript = {
  browserBuildOptions(options?: Options): BuildOptions & { write: false };
  nodeBuildOptions(options?: Options): BuildOptions & { write: false };
  buildNodeBundles(options?: Options): Promise<BuildResult[]>;
  buildUi(options?: Options): Promise<UiOutput>;
  compactEnglishSource(zh: string, en: string): string;
  escapeRawText(text: string, tag: 'script' | 'style'): string;
  transformUiCss(css: string): Promise<{ code: string }>;
};

let script: BuildScript;
beforeAll(async () => {
  // Importing the build script must not publish files; all the helpers below build in memory.
  script = await import(new URL('../../scripts/build.mjs', import.meta.url).href) as BuildScript;
});

function singleFile(result: BuildResult) {
  const file = result.outputFiles?.[0];
  if (!file || result.outputFiles?.length !== 1) throw new Error('Expected one in-memory output');
  return file;
}

function localeInputs(result: BuildResult) {
  if (!result.metafile) throw new Error('Expected an esbuild metafile');
  return Object.keys(result.metafile.inputs).flatMap((path) => {
    const normalized = path.replaceAll('\\', '/');
    return /(?:^|\/)node_modules\/zod\/v4\/locales\//u.test(normalized) ? [posix.basename(normalized)] : [];
  }).sort();
}

function bundledEnglishBytes(result: BuildResult) {
  const output = Object.values(result.metafile?.outputs ?? {})[0];
  const bytes = output?.inputs['mcp-server/ui/i18n/locales/en.ts']?.bytesInOutput;
  if (bytes === undefined) throw new Error('No English table in the browser bundle');
  return bytes;
}

async function buildArtifacts(optimize: boolean) {
  const options = { optimize, metafile: true };
  const [{ browser, css, html }, nodes] = await Promise.all([script.buildUi(options), script.buildNodeBundles(options)]);
  const findNodeOutput = (suffix: string) => {
    const result = nodes.find((node) => singleFile(node).path.replaceAll('\\', '/').endsWith(suffix));
    if (!result) throw new Error(`No in-memory Node output for ${suffix}`);
    return result;
  };
  return {
    browser, css: css.code, html,
    server: findNodeOutput('/mcp-server/index.js'),
  };
}

function runCommonJs<T>(code: string): T {
  const module = { exports: {} };
  new Function('module', code)(module);
  return module.exports as T;
}

describe('Batch 3 single-page and Node bundle slimming', () => {
  it('reduces real in-memory JS and HTML output bytes without minifying Node', async () => {
    const [baseline, optimized] = await Promise.all([buildArtifacts(false), buildArtifacts(true)]);
    const measure = ({ browser, css, html, server }: typeof optimized) => ({
      'browser JS': singleFile(browser).contents.byteLength,
      CSS: Buffer.byteLength(css),
      HTML: Buffer.byteLength(html),
      'mcp-server/index.js': singleFile(server).contents.byteLength,
      'EN module in browser JS': bundledEnglishBytes(browser),
    });
    const before = measure(baseline);
    const after = measure(optimized);
    console.info('Bundle sizes in bytes (baseline → optimized):\n' + Object.entries(before)
      .map(([name, bytes]) => `${name}: ${bytes} → ${after[name as keyof typeof after]}`).join('\n'));

    const baselineJs = singleFile(baseline.browser).text;
    const optimizedJs = singleFile(optimized.browser).text;
    const inlineJs = [...optimized.html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].at(-1)?.[1];
    if (inlineJs === undefined) throw new Error('Expected a browser script in the HTML');
    expect(inlineJs).toBe(script.escapeRawText(optimizedJs, 'script'));
    expect(Buffer.byteLength(inlineJs)).toBeLessThan(1_000_000);
    expect(() => new Script(inlineJs)).not.toThrow();
    expect(optimized.html).toContain('<meta charset="utf-8"');
    expect(optimized.html).toContain(`<style>${script.escapeRawText(optimized.css, 'style')}</style>`);
    expect(optimized.html).not.toMatch(/fonts[.]googleapis[.]com|@font-face|data:font/iu);
    expect(after.HTML).toBeLessThan(10 * 1024 * 1024);
    expect(after.HTML).toBeLessThan(before.HTML - 300_000);
    expect(after['browser JS']).toBeLessThan(before['browser JS'] - 300_000);
    expect(after.CSS).toBeLessThanOrEqual(before.CSS);
    expect(after['mcp-server/index.js']).toBeLessThan(before['mcp-server/index.js'] - 100_000);
    expect(script.nodeBuildOptions().minify ?? false).toBe(false);
    for (const name of ['browser', 'server'] as const) {
      expect(localeInputs(baseline[name])).toContain('ar.js');
      expect(localeInputs(optimized[name])).toEqual(['en.js', 'index.js']);
    }
    expect(baselineJs).toMatch(/\\u4e[\da-f]{2}/iu);
    expect(optimizedJs).not.toMatch(/\\u4e[\da-f]{2}/iu);
    expect(optimizedJs).toContain('等待数据');
    const sampleKey = '"activity.activityDescription.taskAction"';
    expect(optimizedJs).toContain(sampleKey);
    expect(optimizedJs.split(sampleKey).length).toBe(baselineJs.split(sampleKey).length - 1);
    expect(after['EN module in browser JS']).toBeLessThan(before['EN module in browser JS'] - 40_000);
  });

  it('reconstructs all English strings and preserves compact exports', async () => {
    type LocaleExports = {
      EN: Record<string, string>;
      ZH_CN: Record<string, string>;
      COMPACT_EN: Record<string, string>;
      COMPACT_TERM_OVERRIDES: Record<string, string>;
    };
    const loadLocales = async (optimize: boolean) => {
      const options = script.browserBuildOptions({ optimize });
      const result = await build({
        ...options, globalName: 'locales',
        stdin: {
          resolveDir: options.absWorkingDir,
          contents: `export { EN, COMPACT_EN, COMPACT_TERM_OVERRIDES } from './mcp-server/ui/i18n/locales/en.ts';
                     export { ZH_CN } from './mcp-server/ui/i18n/locales/zh-CN.ts';`,
        },
      });
      return new Function(`${singleFile(result).text}\nreturn locales;`)() as LocaleExports;
    };
    const [original, packed] = await Promise.all([loadLocales(false), loadLocales(true)]);
    const keys = Object.keys(original.ZH_CN);
    expect(keys).toHaveLength(1504);
    expect(Object.keys(packed.EN)).toEqual(keys);
    for (const key of keys) expect(packed.EN[key], key).toBe(original.EN[key]);
    expect(packed.ZH_CN).toStrictEqual(original.ZH_CN);
    expect(packed.COMPACT_EN).toStrictEqual(original.COMPACT_EN);
    expect(packed.COMPACT_TERM_OVERRIDES).toStrictEqual(original.COMPACT_TERM_OVERRIDES);
  });

  it('fails fast if the English and Chinese keys differ even at the same table size', () => {
    expect(() => script.compactEnglishSource(
      'export const ZH_CN = { "alpha": "甲", "beta": "乙" } as const;',
      'export const EN = { "alpha": "A", "gamma": "C" };',
    )).toThrow('EN and ZH_CN key sets differ (missing EN: beta; extra EN: gamma)');
  });

  it('preserves default English Zod parsing, errors, locale configuration and JSON schema', async () => {
    type ZodFixture = {
      valid: unknown; defaultIssues: unknown; configuredIssues: unknown;
      englishType: string; locales: string[]; jsonSchema: unknown;
    };
    const contents = `import { z } from 'zod/v4';
      const schema = z.object({ count: z.number().int() });
      export const valid = schema.safeParse({ count: 2 });
      export const defaultIssues = schema.safeParse({ count: '2' }).error.issues;
      export const englishType = typeof z.locales.en;
      z.config(z.locales.en());
      export const configuredIssues = schema.safeParse({ count: '2' }).error.issues;
      export const locales = Object.keys(z.locales);
      export const jsonSchema = z.toJSONSchema(schema, { io: 'input' });`;
    const loadZod = async (options: BuildOptions) => {
      const isBrowser = options.platform === 'browser';
      const result = await build({
        ...options, stdin: { resolveDir: options.absWorkingDir, contents },
        ...(isBrowser ? { globalName: 'zodFixture' } : {}),
      });
      const code = singleFile(result).text;
      return isBrowser
        ? new Function(`${code}\nreturn zodFixture;`)() as ZodFixture
        : runCommonJs<ZodFixture>(code);
    };
    const [baseline, browser, node] = await Promise.all([
      loadZod(script.browserBuildOptions({ optimize: false })),
      loadZod(script.browserBuildOptions()),
      loadZod(script.nodeBuildOptions()),
    ]);
    expect(baseline.locales).toContain('ar');
    expect(baseline.valid).toStrictEqual({ success: true, data: { count: 2 } });
    expect(baseline.defaultIssues).toStrictEqual([{
      expected: 'number', code: 'invalid_type', path: ['count'], message: 'Invalid input: expected number, received string',
    }]);
    expect(baseline.configuredIssues).toStrictEqual(baseline.defaultIssues);
    expect(baseline.englishType).toBe('function');
    expect(baseline.jsonSchema).toMatchObject({ type: 'object', properties: { count: { type: 'integer' } } });
    const expected = { ...baseline, locales: ['en'] };
    expect({ ...browser }).toStrictEqual(expected);
    expect({ ...node }).toStrictEqual(expected);
  });

  it('inlines script and style safely without changing strings, regexes or UTF-8', async () => {
    const code = [
      'const input = "中文\u2028\u2029";',
      'const pattern = /a[</ScRiPt>]/g;',
      'const compare = (x) => x < /script/.test("script");',
      'export const values = ["</script>", "</SCRIPT>", String.raw`</script>`, input, pattern.source,',
      '  pattern.flags, pattern.test("a/"), compare(0), "<!--<script>"];',
    ].join('\n');
    const js = await transform(code, { loader: 'js', format: 'cjs', target: 'es2022', charset: 'utf8', minify: true });
    const inlineScript = script.escapeRawText(js.code, 'script');
    expect(inlineScript).not.toMatch(/<\/script/iu);
    expect(inlineScript).toContain('中文');
    expect(inlineScript).not.toMatch(/[\u2028\u2029]/u);
    expect(inlineScript).toMatch(/\/\/ -->\n$/u);
    expect(runCommonJs(inlineScript)).toMatchObject({
      values: ['</script>', '</SCRIPT>', '</script>', '中文\u2028\u2029', 'a[</ScRiPt>]', 'g', true, true, '<!--<script>'],
    });

    const css = await script.transformUiCss('.fixture::before { content: "中文 </style> </STYLE>"; background: url(</sTyLe>); }');
    const inlineStyle = script.escapeRawText(css.code, 'style');
    expect(inlineStyle).not.toMatch(/<\/style/iu);
    expect(inlineStyle).toContain(String.raw`content:"中文 <\/style> <\/STYLE>"`);
    expect(inlineStyle).toContain(String.raw`url(<\/sTyLe>)`);
    expect(script.escapeRawText('/* 中文 */', 'style')).toBe('/* 中文 */');
    // An unescaped raw CSS token cannot be fixed like a quoted string without changing the tokens.
    expect(() => script.escapeRawText('a{--raw:</style>}', 'style')).toThrow('Unsafe raw </style sequence');
  });
});
