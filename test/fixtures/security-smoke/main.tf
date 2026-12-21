# Security smoke test input. Never applied.
resource "aws_s3_bucket" "data" {
  bucket = "smoke-test"
  acl    = "public-read"
}
