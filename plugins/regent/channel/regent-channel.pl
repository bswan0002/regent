#!/usr/bin/perl
# regent's Claude Code channel server launcher, which plugins/regent/.mcp.json runs.
#
# Usage: perl regent-channel.pl
#
# The folder Claude Code reads the plugin from may hold none of regent's files, so this launcher
# assumes no layout: in a session regent launched (REGENT_THREAD set) it execs the file regent
# names in REGENT_CHANNEL_SERVER, on REGENT_NODE (the Daemon's Node).
#
# In any other session (the user's own) it serves a quiet MCP server with no tools, so the plugin
# never shows as failed in /mcp and costs the session nothing. It answers `initialize`,
# `tools/list`, and `ping`, refuses other requests, and exits when stdin closes or its parent
# dies.
use strict;
use warnings;
use IO::Select;
use JSON::PP;

my $thread = $ENV{REGENT_THREAD} // '';
my $server = $ENV{REGENT_CHANNEL_SERVER} // '';
# A Daemon from before #398 names its checkout instead. A busy one outlives a `git pull`, and
# Claude reads a local plugin in place, so this launcher can meet it. Remove once none can run.
my $root = $ENV{REGENT_ROOT} // '';
$server = "$root/src/adapters/claude/main.ts" if $server eq '' && $root ne '';
if ($thread ne '' && $server ne '' && -f $server) {
  my $node = $ENV{REGENT_NODE} // '';
  $node = 'node' if $node eq '';
  {
    # Reaching the next line means exec failed; that is expected, so no warning.
    no warnings 'exec';
    exec { $node } $node, $server;
  }
  print STDERR "regent channel: cannot run $node: $!\n";
}
print STDERR "regent channel: regent tools are off: REGENT_CHANNEL_SERVER names no file ($server)\n"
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
