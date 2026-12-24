"""Odpowiada na pytania bootstrapu przez prawdziwy pseudoterminal. Użycie: terminal.py PLIK_Z_HASŁEM POLECENIE..."""
import os
import pty
import select
import sys
import time

password = open(sys.argv[1]).read().strip()
answers = [("Operator name: ", "Operator"), ("Operator email: ", "superadmin@example.test"),
           ("Password: ", password), ("Confirm password: ", password)]
pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
pending = output = ""
while select.select([terminal], [], [], 90)[0]:
    try:
        chunk = os.read(terminal, 4096).decode(errors="replace")
    except OSError:  # Linux zgłasza tak koniec terminala
        break
    if not chunk:
        break
    pending += chunk
    output += chunk
    if answers and answers[0][0] in pending:
        time.sleep(0.2)  # pytanie pojawia się tuż przed wyłączeniem echa
        os.write(terminal, (answers.pop(0)[1] + "\r").encode())
        pending = ""
else:
    os.kill(pid, 9)
    print("Polecenie nie zakończyło się w 90 s.", file=sys.stderr)
print(output.replace(password, "***"))
sys.exit(abs(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])))
