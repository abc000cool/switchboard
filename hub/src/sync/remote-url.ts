// What of the repo URL may be printed. It often carries the hub's push credential.

/**
 * A repo URL as it may be printed: `https://<token>@host/…` is a common way to give a hub access.
 * When there is a user part it is cut at the last `@`, because a password pasted in without
 * encoding can hold a `/` or an `@`. The query goes too: some hosts take the token there.
 */
export function withoutUrlPassword(remote: string): string {
  const url = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)/i.exec(remote)
  // `user:password@host:path` is not a form git knows, but people type it.
  if (url === null) return remote.replace(/^([^/:@\s]+):.*@([^/:@]+:)/s, '$1@$2')
  const [, scheme = '', authority = ''] = url
  const plain = remote.replace(/[?#].*$/s, '')
  // `host:7420` is an address; `user:something` is not.
  if (!authority.includes('@') && !/:(?!\d*$)/.test(authority)) return plain
  const user = /^http/i.test(scheme) ? '' : /^[^:@]*/.exec(authority)?.[0]
  return `${scheme}${user ? `${user}@` : ''}${plain.slice(plain.lastIndexOf('@') + 1)}`
}

/** Git repeats the URL it was given in its own errors, sometimes only the part it could not read. */
export function hideRemotePassword(text: string, remote: string): string {
  const shown = withoutUrlPassword(remote)
  if (shown === remote) return text
  const rest = remote.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const login = rest.slice(0, Math.max(0, rest.lastIndexOf('@')))
  const password = login.slice(login.indexOf(':') + 1)
  const query = /[?#](.*)$/s.exec(remote)?.[1] ?? ''
  let out = text.replaceAll(remote, shown)
  // Short pieces are left alone: hiding `git` or `a` would only garble the message.
  for (const secret of [login, password, ...password.split(/[/@]/), query]) {
    if (secret.length >= 6) out = out.replaceAll(secret, '***')
  }
  return out
}
