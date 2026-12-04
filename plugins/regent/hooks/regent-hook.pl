#!/usr/bin/perl
# regent's Claude Code hook: sends one hook event straight to the regent Daemon socket.
#
# Usage: perl regent-hook.pl EVENT < hook-input.json
#
# Inert unless regent launched this session: without REGENT_THREAD it exits at once. It writes
# to stdout only what the Daemon returns as `hookOutput`, which only SessionStart (the context
# reminder after compaction or /clear) and UserPromptSubmit (quiet Messages that join the turn)
# get, both as `additionalContext`, because Claude Code reads some hooks' stdout (PermissionRequest
# takes it as an answer, which withdraws the request regent would show the user as an Approval). It
# always exits 0, so a Daemon that is down never blocks a turn.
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
use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC);

# Must equal PROTOCOL_VERSION in src/protocol.ts (a test checks it).
my $PROTOCOL = 4;
# How long to wait for the Daemon's answer, in seconds. Tests raise it with REGENT_HOOK_TIMEOUT,
# so a loaded machine slows them instead of letting the hook give up before the Daemon commits.
my $REPLY_TIMEOUT = 1;
my $timeout_override = $ENV{REGENT_HOOK_TIMEOUT} // '';
$REPLY_TIMEOUT = $timeout_override if $timeout_override =~ /\A[0-9]+(?:\.[0-9]+)?\z/;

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

# Wait for the welcome and the result, or give up. The clock is monotonic and fractional: with
# whole seconds from `time`, a welcome that arrived just after a second ticked over left no time
# for the result (#81).
my $select = IO::Select->new($client);
my $buffer = '';
my $deadline = clock_gettime(CLOCK_MONOTONIC) + $REPLY_TIMEOUT;
while (($buffer =~ tr/\n//) < 2) {
  my $left = $deadline - clock_gettime(CLOCK_MONOTONIC);
  last if $left <= 0;
  last unless $select->can_read($left);
  my $read = sysread($client, my $chunk, 65536);
  last unless $read;
  $buffer .= $chunk;
}
close $client;

# Print the result frame's hookOutput, if it has one. The result can come before the welcome:
# the Daemon welcomes after a query and answers after a commit, which can finish first (#81).
if ($event eq 'SessionStart' || $event eq 'UserPromptSubmit') {
  my ($frame) = grep { ref $_ eq 'HASH' && ($_->{id} // '') eq 'hook' }
    map { eval { JSON::PP->new->decode($_) } } split /\n/, $buffer;
  my $output = ref $frame eq 'HASH' && ref $frame->{result} eq 'HASH'
    && ref $frame->{result}{result} eq 'HASH' ? $frame->{result}{result}{hookOutput} : undef;
  print JSON::PP->new->canonical->encode($output) if ref $output eq 'HASH';
}
exit 0;
