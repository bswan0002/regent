# Executed by the CLI entry's shebang. Explicit "node bin/regent.js" still
# runs the same JS entry, including when this client falls back to it.
use strict;
use warnings;

(my $entry = __FILE__) =~ s/\.pl\z//;
sub local_cli {
    my $node = $ENV{REGENT_NODE} || 'node';
    exec {$node} $node, $entry, @ARGV;
    die "regent: cannot run node: $!\n";
}

# Keep terminal ownership and the custom command search in this process.
my $command = $ARGV[0] // '';
local_cli() if $command !~ /\A[a-z]+\z/ || $command =~ /\A(?:tui|daemon|init|upgrade|doctor)\z/
    || grep { /\A(?:--(?:no-)?here|--help|--version|-h)(?:=|\z)/ } @ARGV;
my $home = $ENV{HOME} // (getpwuid($<))[7];
my $state = $ENV{REGENT_STATE_DIR} // (($ENV{XDG_STATE_HOME} // "$home/.local/state") . '/regent');
my $path = "$state/daemon.sock";
local_cli() unless -S $path && length($path) <= ($^O eq 'linux' ? 107 : 103);

# build-package stamps this field just like package.json. In a checkout
# read the same commit as readCommitBuild, ignoring the shell's repository.
my $stamp = '';
my $build = $ENV{REGENT_BUILD} // $stamp;
unless (length $build) {
    (my $root = $entry) =~ s{/bin/regent\.ts\z}{};
    local %ENV = %ENV;
    delete @ENV{grep { /^GIT_/ } keys %ENV};
    open my $git, '-|', 'git', '-C', $root, 'log', '-1', '--format=%h@%ct' or die "regent: git: $!\n";
    chomp($build = <$git> // '');
    close $git;
}
local_cli() unless $build =~ /\A[\w.+@-]+\z/;
my $cwd = Cwd::getcwd() // local_cli();
require Socket;
socket(my $socket, Socket::AF_UNIX(), Socket::SOCK_STREAM(), 0) or local_cli();
connect($socket, Socket::sockaddr_un($path)) or local_cli();

# No arguments, credentials or stdin cross the socket until the build agrees.
# Once accepted, a disconnect must never replay a command with side effects.
sub write_all {
    my ($fh, $data) = @_;
    my $offset = 0;
    while ($offset < length($data)) {
        my $n = syswrite($fh, $data, length($data) - $offset, $offset);
        return 0 unless $n;
        $offset += $n;
    }
    return 1;
}
sub read_bytes {
    my ($length) = @_;
    my $bytes = '';
    while (length($bytes) < $length) {
        return undef unless sysread($socket, $bytes, $length - length($bytes), length($bytes));
    }
    return $bytes;
}
{
    local $SIG{PIPE} = 'IGNORE';
    local $SIG{ALRM} = sub { local_cli() };
    alarm 2;
    my $ok = write_all($socket, "run/1 $build $command\n") && (read_bytes(1) // '') eq 'R';
    alarm 0;
    local_cli() unless $ok;
}

# OS arguments and environment values cannot contain NUL. The count
# preserves empty arguments. Hex keeps newlines out of the line protocol.
my @names = qw(
    PATH USER LOGNAME SHELL TZ LANG LC_ALL LC_CTYPE TMPDIR
    XDG_CONFIG_HOME XDG_DATA_HOME XDG_RUNTIME_DIR REGENT_CONFIG_DIR
    REX_BLOCK REX_BIN_DIR REX_SESSION REX_SERVER REX_RUNTIME_DIR REX_WINDOW
    REGENT_TOKEN REGENT_THREAD REGENT_HOOK_CREDENTIAL CLAUDE_CODE_SESSION_ID
    PI_SESSION_FILE PI_SESSION_ID CODEX_THREAD_ID CODEX_SESSION_ID
    REGENT_OPENCODE_SESSION OPENCODE_TERMINAL
);
my @env = map { ($_, $ENV{$_}) } grep { exists $ENV{$_} } @names;
my $request = join("\0", $cwd, scalar @ARGV, @ARGV, "HOME", $home, @env);
write_all($socket, unpack('H*', $request)."\n") or die "regent: lost command socket\n";
$SIG{INT} = sub { exit 130 };
$SIG{PIPE} = 'IGNORE';
my $checkpoint;
while (defined(my $frame = read_bytes(5))) {
    my ($kind, $length) = unpack('aN', $frame);
    exit $length if $kind eq 'X';
    if ($kind eq 'I') {
        # Pull a chunk only when the command actually asks for stdin.
        my $n = sysread(STDIN, my $buf, 32768);
        die "regent: cannot read stdin: $!\n" unless defined $n;
        last unless write_all($socket, 'i'.unpack('H*', $buf)."\n");
        next;
    }
    last unless $kind eq 'O' || $kind eq 'E' || $kind eq 'S';
    my $bytes = read_bytes($length);
    last unless defined $bytes;
    if ($kind eq 'S') {
        ($checkpoint, $bytes) = split /\0/, $bytes, 2;
    }
    exit 0 unless write_all($kind eq 'E' ? \*STDERR : \*STDOUT, $bytes);
}
# Only read-only subscriptions can outlive their Daemon. Give the Node
# follower its position on an unnamed file (a batch can exceed argv limits).
if (length($checkpoint // '') && ($command eq 'wait' || $command eq 'list')) {
    open my $tmp, '+>', undef or die "regent: resume: $!\n";
    print {$tmp} $checkpoint or die "regent: resume: $!\n";
    seek($tmp, 0, 0) or die "regent: resume: $!\n";
    open STDIN, '<&', $tmp or die "regent: resume: $!\n";
    $ENV{REGENT_CLI_RESUME} = '1';
    local_cli();
}
die "regent: the Daemon disconnected during the command\n";
