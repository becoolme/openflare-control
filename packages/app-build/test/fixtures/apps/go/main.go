package main

import (
	"fmt"
	"net/http"
	"os"
)

func main() {
	http.HandleFunc("/", func(writer http.ResponseWriter, request *http.Request) {
		fmt.Fprint(writer, "ok go")
	})
	http.ListenAndServe(":"+os.Getenv("PORT"), nil)
}
