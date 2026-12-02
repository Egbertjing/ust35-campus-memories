/**
 * The site moved from ust35-campus-memories.<account>.workers.dev to msss.<account>.workers.dev.
 * This tiny Worker keeps the old address alive: every request is sent to the same path on the new one.
 * Deploy with: npx wrangler deploy -c wrangler.redirect.jsonc
 */
export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    url.hostname = url.hostname.replace(/^ust35-campus-memories\./, 'msss.');
    // 302/307 (not permanent) so the old name can be reused later; 307 keeps the method for non-GET requests.
    return Response.redirect(url.toString(), request.method === 'GET' || request.method === 'HEAD' ? 302 : 307);
  },
};
