#!/usr/bin/perl
# regent's Claude Code channel server launcher, which plugins/regent/.mcp.json runs.
#
# Usage: perl regent-channel.pl
#
# An installed plugin runs from Claude Code's cache copy of this directory, which holds none of
# regent's source. So this launcher is self-contained, like the hook: in a session regent
# launched (REGENT_THREAD and REGENT_ROOT set) it execs the channel server from the checkout
# regent runs from, REGENT_ROOT/src/adapters/claude/main.ts, on REGENT_NODE (the Daemon's Node).
#
# In any other session (Ben's own) it serves a quiet MCP server with no tools, so the plugin
# never shows as failed in /mcp and costs the session nothing. It answers `initialize`,
# `tools/list`, and `ping`, refuses other requests, and exits when stdin closes or its parent
# dies.
use strict;
use warnings;
use IO::Select;
use JSON::PP;

my $thread = $ENV{REGENT_THREAD} // '';
my $root = $ENV{REGENT_ROOT} // '';
my $server = "$root/src/adapters/claude/main.ts";
if ($thread ne '' && $root ne '' && -f $server) {
  my $node = $ENV{REGENT_NODE} // '';
  $node = 'node' if $node eq '';
  {
    # Reaching the next line means exec failed; that is expected, so no warning.
    no warnings 'exec';
    exec { $node } $node, $server;
  }
  print STDERR "regent channel: cannot run $node: $!\n";
}
print STDERR "regent channel: regent tools are off: REGENT_ROOT does not name a regent checkout ($root)\n"
  if $thread ne '';

my $json = JSON::PP->new->canonical;
my $parent = getppid();
my $select = IO::Select->new(\*STDIN);
$| = 1;
my $buffer = '';
while (1) {
  # Exits when the parent dies, even if it never closed the pipe.
  exit 0 if getppid() != $parent || getppid() == 1;
  next unless $select->can_read(1);
  my $read = sysread(STDIN, my $chunk, 65536);
  exit 0 unless $read;
  $buffer .= $chunk;
  while ($buffer =~ s/\A([^\n]*)\n//) {
    my $line = $1;
    next if $line !~ /\S/;
    my $message = eval { $json->decode($line) };
    next unless ref $message eq 'HASH' && exists $message->{id};
    my $method = $message->{method} // '';
    my $reply = { jsonrpc => '2.0', id => $message->{id} };
    if ($method eq 'initialize') {
      $reply->{result} = {
        protocolVersion => $message->{params}{protocolVersion} // '2025-06-18',
        capabilities => { tools => {} },
        serverInfo => { name => 'regent', version => '0' },
      };
    } elsif ($method eq 'tools/list') {
      $reply->{result} = { tools => [] };
    } elsif ($method eq 'ping') {
      $reply->{result} = {};
    } else {
      $reply->{error} = { code => -32601, message => "regent tools are off in this session: $method" };
    }
    print $json->encode($reply), "\n";
  }
}
