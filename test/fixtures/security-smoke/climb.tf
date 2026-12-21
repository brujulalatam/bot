# Security smoke test input: a local source that climbs out of the copy Trivy reads, towards the
# scan's other copy of escape/main.tf, where the remote source is not rewritten.
module "climb" {
  source = "../head/escape"
}
