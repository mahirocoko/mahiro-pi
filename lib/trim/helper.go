// The builder compiles this adapter with the pinned Caveman trim2 package.
package main

import (
	"encoding/json"
	"io"
	"os"

	"github.com/JuliusBrussee/caveman/engine/trim2"
)

func main() {
	var request struct{ Text, Query string }
	if json.NewDecoder(io.LimitReader(os.Stdin, 384*1024)).Decode(&request) != nil || len(request.Text) > 64*1024 || len(request.Query) > 512 {
		os.Exit(2)
	}
	result := trim2.Compress(request.Text, request.Query, trim2.Options{Point: "balanced"})
	if json.NewEncoder(os.Stdout).Encode(result.Output) != nil {
		os.Exit(2)
	}
}
