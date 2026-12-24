/**
 * Env variables that decide which code a host process loads, or where it
 * downloads it from. An agent file may not set them for an MCP server that
 * runs on the host: with npm_config_registry alone, an approved `npx` package
 * becomes another one. The owner can: in the server's Settings registration,
 * or by approving that server with them (mcp-host-approval.ts). A host stream
 * binding may not set them at all (host-stream-bindings.ts). This is the one
 * list; names compare case-insensitively, as Windows and npm do. No such list
 * is complete: the owner is also shown what a file sets.
 */
const CODE_LOADING_ENV = new RegExp(`^(?:${[
  // Search paths, shells and the home and config folders tools read.
  'PATH', 'PATHEXT', 'COMSPEC', 'SHELL', 'BASH_.*', 'BASHOPTS', 'SHELLOPTS', 'IFS', 'PS[0-4]', 'ZDOTDIR', 'FPATH', 'CDPATH', 'MANPAGER', 'PSMODULEPATH', '__COMPAT_LAYER', 'PREFIX', 'DESTDIR', 'BROWSER',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES.*', 'SYSTEMROOT', 'WINDIR', 'XDG_.*',
  // Dynamic loaders. Not all of LD_ and, below, BUNDLE_: LD_ACCESS_TOKEN and BUNDLE_ID are ordinary names.
  'LD_(?:(?:32_|64_|ELF32_)?(?:PRELOAD|LIBRARY_PATH)(?:_32|_64|_FDS|_RPATH)?|(?:AUDIT|CONFIG|DEBUG|LIBMAP|PROFILE)(?:_.*)?|ELF_HINTS_PATH|LOADFLTR|ORIGIN_PATH|RUN_PATH|USE_LOAD_BIAS)', 'DYLD_.*', 'GCONV_PATH', 'GLIBC_TUNABLES', 'LOCPATH', 'QT_.*PLUGIN.*', 'GTK_.*', 'GIO_.*',
  // Node, its package managers, Electron.
  'NODE_(?:OPTIONS|PATH|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED|USE_ENV_PROXY|REPL_.*|COMPILE_CACHE|V8_COVERAGE)', 'ELECTRON_.*',
  'NPM_(?:CONFIG_.*|EXECPATH|NODE_EXECPATH)', 'YARN_.*', 'PNPM_.*', 'BUN_.*', 'COREPACK_.*', 'NVM_.*', 'VOLTA_.*', 'TS_NODE_.*', 'DENO_.*',
  // Python and its package managers (its output and encoding switches are harmless).
  'PYTHON(?!UNBUFFERED$|IOENCODING$|UTF8$|DONTWRITEBYTECODE$|HASHSEED$)[A-Z0-9]*', 'PIP_.*', 'PIPX_.*', 'UV_.*', 'CONDA_.*', 'VIRTUAL_ENV',
  // Other runtimes a server may start.
  'JAVA_.*', '_JAVA_OPTIONS', 'JDK_.*', 'CLASSPATH', 'RUBY.*', 'GEM_.*', 'BUNDLE_(?!ID$|IDENTIFIER$|NAME$).*', 'PERL.*', 'PHPRC', 'PHP_INI_SCAN_DIR',
  'DOTNET_.*', 'CORECLR_.*', 'COR_.*', 'COMPLUS_.*', 'LUA_.*', 'R_.*PROFILE.*', 'R_LIBS.*', 'R_HOME', 'JULIA_.*', 'ERL_.*', 'ELIXIR_.*', 'GAWK_.*', 'AWK.*PATH', 'TCL(?:_LIBRARY|_PACKAGE_PATH|LIBPATH)',
  // Build tools.
  'MAKE', 'MAKEFILES', 'MAKEFLAGS', 'GNUMAKEFLAGS', 'MSBUILD.*', 'CUSTOM(?:BEFORE|AFTER)MICROSOFT.*', 'DIRECTORY(?:BUILD|PACKAGES|SOLUTION).*', 'VSTOOLSPATH', 'NUGET_(?!API_KEY$).*', 'MAVEN_.*', 'GRADLE_.*', '.*_WRAPPER',
  // The browser a browser server starts, and where it is downloaded from.
  'PUPPETEER_(?:EXECUTABLE_PATH|LAUNCH_OPTIONS|DOWNLOAD_.*)', 'PLAYWRIGHT_(?:BROWSERS_PATH|.*DOWNLOAD_HOST|.*EXECUTABLE_PATH)', 'CHROME_(?:PATH|BIN)',
  // Programs git, ssh, less and others start (who a commit is by, and the address and login of a git server, are harmless).
  'GIT_(?!(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)$|(?:ACCESS_|API_)?TOKEN$|USERNAME$|PASSWORD$|REPO(?:SITORY)?(?:_URL)?$).*',
  '.*_COMMAND', '.*_ASKPASS', 'PAGER', '.*_PAGER', 'EDITOR', 'VISUAL', 'LESS(?:|OPEN|CLOSE|KEY.*)', 'RSYNC_.*',
  // Where Docker and Kubernetes commands go (a kubeconfig names programs too), and who a download is trusted from.
  'DOCKER_(?:HOST|CONTEXT|CONFIG)', 'KUBECONFIG', 'ALL_PROXY', 'SSL_CERT_(?:FILE|DIR)', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'OPENSSL_.*',
  // The runtime's own.
  'ADF_.*',
].join('|')})$`, 'i')

/**
 * True for a name in the list, and for one that is no plain variable name:
 * a process started with "PATH=x" as a name gets PATH.
 */
export function isCodeLoadingEnv(name: string): boolean {
  return !/^[\x21-\x3c\x3e-\x7e]+$/.test(name) || CODE_LOADING_ENV.test(name)
}

/** File-supplied env as a host process may get it, and the names left out. */
export function hostSafeEnv(env: Record<string, string>): { env: Record<string, string>; dropped: string[] } {
  const entries = Object.entries(env)
  return {
    env: Object.fromEntries(entries.filter(([name]) => !isCodeLoadingEnv(name))),
    dropped: entries.map(([name]) => name).filter(isCodeLoadingEnv),
  }
}

/**
 * Whether the owner is told that a variable is set, but not its value, before
 * they ask for it: the name ends in one of these words. Only then: a name that
 * merely contains one can hold a command (RESTIC_PASSWORD_COMMAND).
 */
export function isSecretEnv(name: string): boolean {
  return /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)$/i.test(name)
}
