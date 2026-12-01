#!/usr/bin/perl
# regent's Claude Code hook: sends one hook event straight to the regent Daemon socket.
#
# Usage: perl regent-hook.pl EVENT < hook-input.json
#
# Inert unless regent launched this session: without REGENT_THREAD it exits at once. It writes
# to stdout only what the Daemon returns as `hookOutput`, which only SessionStart gets (the
# context reminder after compaction or /clear, as `additionalContext`), because Claude Code reads
# some hooks' stdout (UserPromptSubmit adds it to the prompt, and PermissionRequest takes it as
# an answer, which withdraws the request regent would show Ben as an Approval). It always exits
# 0, so a Daemon that is down never blocks a turn.
#
# It speaks the Daemon socket protocol (src/protocol.ts): a hello frame, then one
# `claude-hook` call, then it waits briefly for the result so that hook events reach the
# Daemon in the order Claude fired them. Ported from the turn spike's turnspy hook
# (~/Dev/relay/turn-spike/plugin/turnspy/hooks/hook.pl).
use strict;
use warnings;
use IO::Socket::UNIX;
use IO::Select;
use JSON::PP;

# Must equal PROTOCOL_VERSION in src/protocol.ts (a test checks it).
my $PROTOCOL = 3;
my $REPLY_TIMEOUT = 1;

my $event = shift // '';
my $thread = $ENV{REGENT_THREAD} // '';
exit 0 if $thread eq '';
my $token = $ENV{REGENT_TOKEN} // '';
my $socket = $ENV{REGENT_SOCKET} // '';
exit 0 unless $event =~ /\A[A-Za-z]+\z/;
exit 0 unless $thread =~ /\A[0-9a-fA-F-]{36}\z/;
exit 0 unless $token =~ /\A[0-9a-f]{64}\z/;
exit 0 unless $socket ne '' && -S $socket;

local $/;
my $input = <STDIN>;
$input = 'null' if !defined $input || $input !~ /\S/;
# JSON never has a raw line break inside a string, so these are whitespace between tokens.
$input =~ s/[\r\n]+/ /g;
$input =~ s/\s+\z//;

my $client = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $socket) or exit 0;
print $client qq({"type":"hello","protocol":$PROTOCOL,"build":"regent-hook","client":"hook"}\n);
print $client qq({"id":"hook","call":{"type":"claude-hook","threadId":"$thread","token":"$token","event":"$event","input":$input}}\n);

# Wait for the welcome and the result, or give up.
my $select = IO::Select->new($client);
my $buffer = '';
my $deadline = time + $REPLY_TIMEOUT;
while (($buffer =~ tr/\n//) < 2) {
  my $left = $deadline - time;
  last if $left <= 0;
  last unless $select->can_read($left);
  my $read = sysread($client, my $chunk, 65536);
  last unless $read;
  $buffer .= $chunk;
}
close $client;

# The result frame is the second line: print its hookOutput, if it has one.
if ($event eq 'SessionStart') {
  my @lines = split /\n/, $buffer;
  my $frame = eval { JSON::PP->new->decode($lines[1] // '') };
  my $output = ref $frame eq 'HASH' && ref $frame->{result} eq 'HASH'
    && ref $frame->{result}{result} eq 'HASH' ? $frame->{result}{result}{hookOutput} : undef;
  print JSON::PP->new->canonical->encode($output) if ref $output eq 'HASH';
}
exit 0;
