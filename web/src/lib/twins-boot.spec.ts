import { describe, expect, it } from 'vitest';

import { withTwinsBoot } from '../../scripts/twins-boot.mjs';

describe('the twins boot', () => {
	it('goes in at the mark as one classic script that parses', () => {
		const page = withTwinsBoot('<body>$& <!--twins-boot--><div></div></body>');
		const [, script, rest] =
			/^<body>\$& <script>([\s\S]*)<\/script>(<div><\/div><\/body>)$/.exec(page) ?? [];
		expect(rest).toBe('<div></div></body>');
		expect(script).not.toContain('</');
		expect(() => new Function(script!)).not.toThrow();
	});

	it('fails the build on a page with no mark', () => {
		expect(() => withTwinsBoot('<body></body>')).toThrow(/twins-boot/);
	});
});
