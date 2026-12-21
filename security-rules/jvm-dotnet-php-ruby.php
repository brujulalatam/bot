<?php
// ruleid: lyzard.php.injection-from-request
system("ping " . $_GET["host"]);
// ok: lyzard.php.injection-from-request
system("ping " . escapeshellarg($_GET["host"]));
