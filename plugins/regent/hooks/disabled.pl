#!/usr/bin/perl
# Installed plugins load in unrelated Claude sessions too. Answer the MCP
# handshake with no tools, without starting Node or contacting Regent.
use strict;
use warnings;
use IO::Select;
use JSON::PP;

my $json = JSON::PP->new->canonical;
my $parent = getppid();
my $input = IO::Select->new(\*STDIN);
my $buffer = '';
$| = 1;
while (1) {
  # Claude can die without closing a pipe that another process still holds.
  exit 0 if getppid() != $parent || $parent == 1;
  next unless $input->can_read(1);
  exit 0 unless sysread(STDIN, $buffer, 65536, length $buffer);
  while ($buffer =~ s/\A([^\n]*)\n//) {
    my $message = eval { $json->decode($1) };
    next unless ref $message eq 'HASH' && defined $message->{id};
    my $method = $message->{method} // '';
    my $reply = { jsonrpc => '2.0', id => $message->{id} };
    if ($method eq 'initialize') {
      $reply->{result} = {
        protocolVersion => $message->{params}{protocolVersion} // '2025-06-18',
        capabilities => { tools => {} },
        serverInfo => { name => 'regent', version => '0' },
      };
    } elsif ($method eq 'tools/list') { $reply->{result} = { tools => [] } }
    elsif ($method eq 'ping') { $reply->{result} = {} }
    else { $reply->{error} = { code => -32601, message => 'No Regent Thread attached' } }
    print $json->encode($reply), "\n";
  }
}
