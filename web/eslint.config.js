import prettier from 'eslint-config-prettier';
import path from 'node:path';
import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import { defineConfig, includeIgnoreFile } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';

const gitignorePath = path.resolve(import.meta.dirname, '.gitignore');

const NAME_THE_UNION =
	"Give this union a name (`type Mode = 'a' | 'b'`) instead of spelling it inline, so its values have one home to find them by.";

const SAY_WHICH =
	"A swallowed rejection loses the write with nothing on screen to say so. Say which one this is: dropRejection('reason') when nothing is owed, surfaceError('message') when the user has to hear about it ($lib/app/errors).";

const CONSOLE_IS_NOT_HANDLING =
	"A console line is not handling: nobody reading the note sees it. surfaceError('message') flashes the notice and logs ($lib/app/errors); dropRejection('reason') if the failure is genuinely owed nothing.";

const SPELL_THE_CHORD =
	'Escape and Ctrl-C are one exit gesture here. Ask isEscChord(e) from $lib/dom, so no surface can end up answering half of it.';

const ASSERT_IN_THE_CALLEE =
	'A `!` on a call result asserts a contract the callee does not state. Move the assertion inside it (a variant that throws, or one that cannot return null), or handle the null here.';

const ASK_THE_KEYCHAIN =
	'keys.on and keys.setUp mirror the keychain for the screens, and read false until it publishes. A module decides by asking the keychain: recordedOn() from $lib/notes/recorded, or the chain itself.';

const NARROW_DONT_CAST =
	'This asserts what the DOM does not promise: an inline `<svg>` is an Element and no HTMLElement, and a target that is no element at all has neither closest nor matches. Narrow with targetEl() from $lib/dom, or declare the element on the handler parameter with WithTarget.';

// Outside the app tsconfig, so type-aware rules would mistype them.
const UNTYPED = ['src/service-worker.ts'];

const TESTS = ['**/*.spec.ts', '**/*.test.ts', '**/*.bench.ts'];

// A later block's options for a rule replace an earlier block's, so a file
// exemption must restate every selector it keeps.
const restrict = (...rules) => ({ 'no-restricted-syntax': ['error', ...rules] });

const rejection = (body) => {
	const fn = ':matches(ArrowFunctionExpression, FunctionExpression)';
	return [
		`CallExpression[callee.property.name='catch'] > ${fn} > ${body}`,
		`CallExpression[callee.property.name='then'][arguments.length=2] > ${fn}:last-child > ${body}`
	].join(', ');
};

const HOUSE = [
	// Parameters are exempt; there the signature is the declaration. Selectors,
	// not types, so this also covers the `UNTYPED` files.
	{
		// `:matches` so `$state.raw` counts too.
		selector:
			"CallExpression:matches([callee.name='$state'], [callee.object.name='$state']) > TSTypeParameterInstantiation > TSUnionType:has(TSLiteralType > Literal)",
		message: NAME_THE_UNION
	},
	{
		selector:
			'VariableDeclarator > Identifier > TSTypeAnnotation > TSUnionType:has(TSLiteralType > Literal)',
		message: NAME_THE_UNION
	},
	{
		selector: 'PropertyDefinition > TSTypeAnnotation > TSUnionType:has(TSLiteralType > Literal)',
		message: NAME_THE_UNION
	},
	{
		selector: rejection('BlockStatement[body.length=0]'),
		message: SAY_WHICH
	},
	{
		selector: rejection(
			":matches(CallExpression[callee.object.name='console'], BlockStatement[body.length>0]:not(:has(> :not(ExpressionStatement[expression.callee.object.name='console']))))"
		),
		message: CONSOLE_IS_NOT_HANDLING
	}
];

// Two child arms, not a descendant match, which would also flag
// `as HTMLElement[]`. Each arm repeats `TSAsExpression >`; esquery anchors a
// `>` outside `:matches` to the node `:matches` picks.
const DOM_CAST = {
	selector:
		':matches(TSAsExpression > TSTypeReference, TSAsExpression > TSUnionType > TSTypeReference) > Identifier[name=/^(HTML\\w*)?Element$/]',
	message: NARROW_DONT_CAST
};

// `xs.at(-1)!` is allowed, like `xs[i]!` after a bounds check.
const BANG_ON_CALL = {
	selector: "TSNonNullExpression > CallExpression:not([callee.property.name='at'])",
	message: ASSERT_IN_THE_CALLEE
};

// `case 'Escape':` in the grammar switch is a key name, not an exit.
const ESC_CHORD = {
	selector: "BinaryExpression[operator=/^[!=]==$/] > Literal[value='Escape']",
	message: SPELL_THE_CHORD
};

const MIRROR = {
	selector:
		"MemberExpression[object.name='keys'][property.name=/^(on|setUp)$/]:not(AssignmentExpression > MemberExpression.left)",
	message: ASK_THE_KEYCHAIN
};

/** isEscChord's module, which has to spell the chord once. */
const CHORD_HOME = ['src/lib/dom.ts'];

export default defineConfig(
	includeIgnoreFile(gitignorePath),
	{ ignores: ['docs/', 'src/lib/markdown/build/'] },
	js.configs.recommended,
	ts.configs.recommended,
	svelte.configs.recommended,
	prettier,
	svelte.configs.prettier,
	{
		languageOptions: { globals: { ...globals.browser, ...globals.node } },
		rules: {
			// typescript-eslint advises turning no-undef off for TypeScript projects.
			'no-undef': 'off',
			eqeqeq: ['error', 'always', { null: 'ignore' }]
		}
	},
	{
		files: ['**/*.ts', '**/*.js', '**/*.mjs', '**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		ignores: UNTYPED,
		languageOptions: {
			parserOptions: {
				// Not fonts.mjs; fonts.spec.ts imports it into the tsconfig project, and a
				// file in both projects is a parse error.
				projectService: {
					allowDefaultProject: [
						'*.js',
						'*.mjs',
						'scripts/favicon.mjs',
						'scripts/icons.mjs',
						'scripts/lib-alias.mjs',
						'scripts/markdown-diff.mjs',
						'scripts/with-browser-lock.mjs'
					]
				},
				extraFileExtensions: ['.svelte'],
				parser: ts.parser
			}
		}
	},
	{
		files: ['**/*.ts', '**/*.svelte', '**/*.svelte.ts'],
		ignores: UNTYPED,
		rules: {
			'@typescript-eslint/switch-exhaustiveness-check': 'error',
			// With verbatimModuleSyntax, a value import of a type is emitted and makes a
			// lazy chunk eager. `typeof import()` is allowed; it's never emitted.
			'@typescript-eslint/consistent-type-imports': [
				'error',
				{ prefer: 'type-imports', fixStyle: 'inline-type-imports', disallowTypeAnnotations: false }
			],
			'@typescript-eslint/no-floating-promises': 'error',
			'@typescript-eslint/no-misused-promises': 'error',
			'@typescript-eslint/no-unsafe-return': 'error',
			'@typescript-eslint/prefer-optional-chain': 'error',
			'@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
			'@typescript-eslint/restrict-template-expressions': [
				'error',
				{ allowNumber: true, allowBoolean: true, allowNullish: true }
			]
		}
	},
	{ rules: restrict(...HOUSE, DOM_CAST, BANG_ON_CALL, ESC_CHORD) },
	// The keychain mirror is for components.
	{ files: ['**/*.ts'], rules: restrict(...HOUSE, DOM_CAST, BANG_ON_CALL, ESC_CHORD, MIRROR) },
	// Tests may cast and assert non-null; a wrong one fails its own case.
	{ files: TESTS, rules: restrict(...HOUSE, ESC_CHORD) },
	{ files: CHORD_HOME, rules: restrict(...HOUSE, DOM_CAST, BANG_ON_CALL, MIRROR) }
);
