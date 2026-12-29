import type { Reroute } from '@sveltejs/kit';

import { permalinkId } from '$lib/notes/permalink';

export const reroute: Reroute = ({ url }) => (permalinkId(url.pathname) === null ? undefined : '/');
